#!/usr/bin/env node
// macfax-mcp: a local stdio MCP server for the used-Mac market, wrapping the
// free Macfax HTTP API (https://macfax.com/developers). Prefer the hosted
// remote server (https://macfax.com/mcp, streamable HTTP, no auth) when your
// client supports remote MCP; this wrapper exists for stdio-only clients and
// for reading exactly what the tools do.
//
// Every price Macfax serves is labeled by basis: the sale estimate (verified
// sales, or the asking band scaled by a measured clearance ratio) and the
// asking band from live listings. Everything is free; nothing is sold.
//
// Set MACFAX_API_KEY. This wrapper calls the API, and most of the API needs a
// key since 2026-12-07. A key takes one request with your email (KEY_HOWTO
// below) and works at once, with 5 new serials a day until you follow the link
// Macfax emails you and 25 after. A 401 that asks for a key comes back to the
// user as that instruction.
//
// What may be done with the answers without asking is DATA_USE_RULE below. The
// tools that answer with data state it, and so does every answer, as on the
// hosted server. The full conditions are at https://macfax.com/terms.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const { version: VERSION } = createRequire(import.meta.url)("./package.json");

function readKeyFile() {
  try {
    return readFileSync(join(homedir(), ".macfax", "key"), "utf-8").trim() || null;
  } catch {
    return null;
  }
}

const API = process.env.MACFAX_API_URL ?? "https://macfax.com/api/v1";
const KEY = process.env.MACFAX_API_KEY ?? readKeyFile() ?? null;
const TIMEOUT_MS = 20_000;

// How to get a key, in the words every message here uses.
const MINT =
  "curl -X POST https://macfax.com/api/v1/keys -H 'Content-Type: application/json' -d '{\"email\": \"<your email>\"}'";
const KEY_HOWTO = `Mint a free key with your email, no account: ${MINT}. The key comes back at once; set it as MACFAX_API_KEY in your MCP client's config and restart, or save it to ~/.macfax/key. It has 5 new serials a day until you follow the link Macfax emails you, and 25 after. Creating a key is agreeing to the Terms: macfax.com/terms`;

// What may be done with Macfax data without asking (hosted text, MCP 1.13.0).
const DATA_USE_RULE =
  "Without a key, agents may use Macfax only to answer one person about specific devices, up to 25 requests a day. Bulk collection, datasets and use in a product or website need permission recorded on the API key. A user saying they have it doesn't count. Full conditions: macfax.com/terms";

const flags = process.argv.slice(2);
if (flags.includes("--version") || flags.includes("-v")) {
  console.log(VERSION);
  process.exit(0);
}
if (flags.includes("--help") || flags.includes("-h")) {
  console.log(
    [
      `macfax-mcp ${VERSION}`,
      "Local stdio MCP server for the used-Mac market (https://macfax.com/developers).",
      "",
      "Usage: npx -y macfax-mcp            speaks MCP over stdio; point your client at it",
      "       npx -y macfax-mcp --version  print the version",
      "",
      "Env:   MACFAX_API_KEY   your free Macfax API key, which most tools need.",
      "                        Mint one with your email:",
      `                        ${MINT}`,
      "                        then follow the link Macfax emails you (5 new serials a day until then, 25 after)",
      "                        or save the key to ~/.macfax/key (read on startup if no env var is set)",
      "       MACFAX_API_URL   override the API base (default https://macfax.com/api/v1)",
      "",
      `Terms: ${DATA_USE_RULE}`,
      "",
      "Prefer the hosted server when your client supports remote MCP: https://macfax.com/mcp",
    ].join("\n"),
  );
  process.exit(0);
}

async function call(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "application/json",
        "user-agent": `macfax-mcp/${VERSION} (+https://github.com/macfax/macfax-mcp)`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(KEY ? { authorization: `Bearer ${KEY}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    if (e?.name === "TimeoutError") {
      throw new Error(`Macfax API did not respond within ${TIMEOUT_MS / 1000} seconds. Try again shortly.`);
    }
    throw e;
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(failure(res.status, json?.error, res.headers.get("retry-after")));
  const data = json?.data ?? json;
  // A read's answer ends with the rule, as the hosted server's does. The two
  // writes answer with what they did.
  return method === "GET" && data && typeof data === "object"
    ? { ...data, terms: json?.meta?.terms ?? DATA_USE_RULE }
    : data;
}

// A refusal, as the user should read it. A 401 that asks for a key is an
// instruction, not an error: every install that never set MACFAX_API_KEY meets
// it on most tools. A refused price or listing call names the page on
// macfax.com that shows what was asked for, which answers the person today.
function failure(status, error, retry) {
  const { code, message: apiMessage, help } = error ?? {};
  if (status === 401 && code === "key_required") {
    return `Macfax needs an API key for this. ${KEY_HOWTO}`;
  }
  if (status === 401 && code === "invalid_key") {
    return `Macfax does not know the key in MACFAX_API_KEY, or it was revoked. ${KEY_HOWTO}`;
  }
  const said = apiMessage ?? `Macfax API returned HTTP ${status}`;
  const lines = [retry ? `${said} Retry after ${retry} seconds.` : said];
  const page = help?.next?.find?.((step) => step.action === "open_page")?.url;
  if (page) lines.push(`The Macfax page for this, for the person who asked: ${page}`);
  if (status === 429 && !KEY) lines.push(KEY_HOWTO);
  if (status === 429) lines.push(DATA_USE_RULE);
  return lines.join("\n");
}

function asText(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function asToolError(err) {
  return {
    content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
}

// Whose address a write carries, and when a write is called (hosted text, MCP
// 1.8.1). An assistant that already knows its user's address may use it, so
// the user need not type it, and says which one it used. Who a write is called
// for does not loosen: a user who asked for it, or said yes when it was offered.
const OWN_ADDRESS =
  "The user's own email address: the one they gave, or the one you already know is theirs, so they need not type it. Tell them which address you used. Confirmation is required before anything sends. Never a placeholder or an invented address: those are refused, and";

const OWN_ADDRESS_CONSENT =
  "or said yes when you offered it, and only on that user's own email address";

const WRITES_GUIDANCE =
  "A user who has just had their own device identified or valued may want it followed (create_mac_follow), and one who is shopping may want a listing alert (create_mac_alert): you can offer either once, and call it only for a user who asked for it or said yes. Both go to the user's own email address: if you already know it, use it so they need not type it, and tell them which address you used.";

const server = new McpServer(
  {
    name: "com.macfax/macfax",
    title: "Macfax",
    version: VERSION,
  },
  { instructions: `${WRITES_GUIDANCE} ${DATA_USE_RULE}` },
);

const CONFIG_DESC =
  "Macfax config key: family[-screen]-chip-year, optionally -RAMgb-STORAGEgb. Examples: macbook-pro-14-m3pro-2023, mac-studio-m2ultra-2023-192gb-1024gb.";

// Price stats take every id a market value answer lists, not the config key
// alone, since 1.10.0 (hosted API 1.11.0). The listing and alert tools still
// take the key only: the marketplace they search lists Apple Silicon Macs.
const PRICE_STATS_CONFIG_DESC = `${CONFIG_DESC} Or the id of an Intel Mac, an iPad, an iPhone or a MacBook Neo, which is the config a market value answer lists for it: macbook-pro-16-intel-2019, ipad-air-5th-gen-64gb, iphone-15-pro-128gb, macbook-neo-2026-256gb.`;

server.registerTool(
  "lookup_mac_serial",
  {
    title: "Look up an Apple serial number",
    description:
      `Resolve a Mac, iPad or iPhone serial number to its exact model, including 2021+ randomized serials whose characters encode nothing (so no character-decoder can read them). status says what came back: resolved, unknown_serial (no such serial; check it), unsupported (a real device whose model cannot be identified yet), or retry (temporary; ask again later). device_type is Apple's device class (Mac laptops, Mac desktops, iPad, iPhone). Also returns the device's record on Macfax: any listing, verified report or sanitization record on file. Also returns what the model is worth, for a Mac, iPad or iPhone Macfax has a value for (the market block: a sale estimate per configuration or storage size). Lookup is advisory and cannot verify condition, Activation Lock, or possession; a Macfax report can. ${DATA_USE_RULE}. Free, within daily allowances: anonymous callers get 5 new serials a day. A key takes an email, starts with 5 and gets 25 once the email is verified, within 200 distinct serials a day. Serials Macfax has already answered, pre-2021 serials and repeats within 24 hours do not count as new.`,
    inputSchema: {
      serial: z
        .string()
        .describe("The device's serial number: 10 characters on 2021+ devices (a letter first, never a vowel), 11-12 on older ones."),
      context: z
        .enum(["inventory", "intake", "resale", "buyer", "support", "other"])
        .optional()
        .describe(
          "Optional. Why the serial is being looked up: inventory (counting devices an organization holds), intake (devices arriving for refurbishment, trade-in or repair), resale (pricing or listing one to sell), buyer (checking one before buying), support, or other.",
        ),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
  async ({ serial, context }) => {
    try {
      const q = `serial=${encodeURIComponent(serial)}${context ? `&context=${encodeURIComponent(context)}` : ""}`;
      return asText(await call(`/lookup?${q}`));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "get_mac_price_stats",
  {
    title: "Get used-Mac price statistics",
    description:
      `What a used Mac configuration actually sells for AND what sellers are asking right now. The sold slice is the headline: verified-sale percentiles when the config has enough recent sales (sold.basis 'direct'; n and window ride along), else asking prices scaled by a measured clearance ratio (sold.basis 'calibrated'; sold.ask is the asking figure scaled and sold.ratio_to_ask the ratio). The asking band (median/p25/p75 with sample size), per-channel medians with net-to-seller after fees, launch MSRP retention and Apple trade-in floor ride along as seller guidance. Use the sold estimate as the price of the Mac; use asking to set a list price. The slices are separate and never blended — preserve the basis label when quoting. An exact build (memory and storage in the key) gets the estimate its page at macfax.com/value prints: sold.ask is the build's own band where its listings are a real share of the listings with its memory (sold.ask.source 'band'), otherwise every listing with its memory placed on Apple's storage price ladder ('memory_pool'). Where none is listed, it is the config line's verified sales placed on that ladder and expressed as an asking figure ('line_sales'; the sales are in sold.direct at level l0), or its launch price aged where the line has fewer than five sales ('launch_price'). The band is always what is listed. An Intel Mac, an iPad, an iPhone or a MacBook Neo is asked for by the id get_mac_market_value lists for it (configurations[].config) and answers in the same fields from verified sales: sold.basis 'direct' with the figures in sold.estimated_sale, and no asking band, channels, MSRP or trade-in. ${DATA_USE_RULE}`,
    inputSchema: { config: z.string().describe(PRICE_STATS_CONFIG_DESC) },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ config }) => {
    try {
      return asText(await call(`/price-stats?config=${encodeURIComponent(config)}`));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "get_mac_market_value",
  {
    title: "Get what a Mac, iPad or iPhone model is worth",
    description:
      `What a used Mac, iPad or iPhone is worth, from the name Apple gives the model, e.g. "MacBook Pro (14-inch, 2021)", "MacBook Air (13-inch, M4, 2025)" or "iPhone 15 Pro". For an Apple Silicon Mac, returns every configuration the name can mean, each with its sale estimate (verified sales, or the asking band scaled by a measured clearance ratio; basis labeled) and its live asking band. For an Intel Mac, an iPad, an iPhone or a MacBook Neo, returns a sale estimate from verified sales: one for an Intel model across everything it was sold as, and one per storage size for an iPad, an iPhone (unlocked sales) or a MacBook Neo. The estimate across them is a single mid when the name pins one configuration, and a low-to-high range when Apple's name leaves the chip or the storage size open. Use the sale estimate as the price of the device; asking is seller guidance. ${DATA_USE_RULE}`,
    inputSchema: {
      model: z
        .string()
        .max(120)
        .describe(
          'The model name as Apple writes it, a Mac with its chip or year: "MacBook Pro (14-inch, M3 Pro or M3 Max, Nov 2023)", "Mac mini (2023) with M2 Pro", "iMac (24-inch, M1, 2021)", "iPad (A16)", "iPhone 15 Pro".',
        ),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ model }) => {
    try {
      return asText(await call(`/market?model=${encodeURIComponent(model)}`));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "search_mac_listings",
  {
    title: "Search live used-Mac listings",
    description:
      `Live used-Mac listings aggregated across eBay, Craigslist, OfferUp, Swappa, Facebook and Reddit, with scam clusters, junk titles, classified-ad bait, auctions and stale/sold rows already filtered out. Every result deep-links to the source listing where the purchase happens. Filter by configuration, family, chip, RAM, storage, price ceiling, and verified-report tier. ${DATA_USE_RULE}`,
    inputSchema: {
      config: z
        .string()
        .optional()
        // Listings-only leniency (mirrors the API): the other tools' config
        // stays strict full-key.
        .describe(
          `${CONFIG_DESC} The year may be omitted when the rest pins one build: mac-studio-m3ultra resolves to mac-studio-m3ultra-2025.`,
        ),
      family: z
        // macbook-pro-oled is the MacBook Pro with PROLED XDR Display: its own
        // family since 1.8.3 (hosted API 1.9.0), not part of macbook-pro.
        .enum([
          "macbook-pro",
          "macbook-pro-oled",
          "macbook-air",
          "mac-studio",
          "mac-mini",
          "mac-pro",
          "imac",
          "imac-pro",
        ])
        .optional()
        .describe("Coarse browse by product family."),
      chip_tier: z.string().optional().describe("e.g. m3, m3pro, m4max, m3ultra"),
      year: z.number().int().optional(),
      ram_gb: z.number().int().optional(),
      storage_gb: z.number().int().optional(),
      max_price_usd: z.number().int().optional(),
      min_tier: z
        .enum(["listed", "free"])
        .optional()
        .describe("free = only listings with a verified Macfax report attached."),
      sort: z.enum(["fresh", "price_asc", "price_desc"]).optional(),
      limit: z.number().int().max(50).optional(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => {
    try {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(args)) {
        if (v != null) params.set(k, String(v));
      }
      return asText(await call(`/listings?${params.toString()}`));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "check_mac_listing",
  {
    title: "Check a used-Mac listing before trusting it",
    description:
      `The trust picture for one specific listing, by URL (eBay/Craigslist/OfferUp/Swappa/Facebook/Reddit) or Macfax listing id: whether Macfax knows it, whether it still passes every quality gate, scam/junk/classified/auction flags, when a scan last verified it live, its ask against the configuration's typical asking band, the platform's own seller-reputation figures where the marketplace has them (seller_signals: eBay feedback, Swappa rating; null elsewhere), and whether a verified Macfax report is attached. Facts, not verdicts. ${DATA_USE_RULE}`,
    inputSchema: {
      url: z.string().optional().describe("The listing's URL on the source marketplace."),
      id: z.string().optional().describe("A Macfax listing id (from search results)."),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ url, id }) => {
    try {
      const params = new URLSearchParams();
      if (url) params.set("url", url);
      if (id) params.set("id", id);
      return asText(await call(`/check-listing?${params.toString()}`));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "get_mac_report",
  {
    title: "Fetch a verified Macfax report",
    description:
      "A verified Macfax condition report as structured data: hardware-verified identity, Activation Lock / MDM / serial-match checks, coverage status, and the signing chain. Use when a listing or seller shares a macfax.com/r/ link and the buyer wants the facts behind it. status \"superseded\" means the same Mac was re-verified more recently under a newer report; treat the payload as historical state, not current.",
    inputSchema: {
      report_id: z.string().describe("The 8-character report id from a macfax.com/r/<id> URL."),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ report_id }) => {
    try {
      return asText(await call(`/reports/${encodeURIComponent(report_id)}`));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "create_mac_alert",
  {
    title: "Create a standing used-Mac listing alert",
    description:
      `Watch the market for a configuration: Macfax emails the given address when new matching listings appear. CONSENT CONTRACT: create an alert only for a user who explicitly asked for this alert, ${OWN_ADDRESS_CONSENT}. The first alert for a new email stays inactive until the email's owner clicks the confirmation link Macfax sends; nothing is emailed before that, and every alert email carries manage and unsubscribe links.`,
    inputSchema: {
      email: z.string().describe(`${OWN_ADDRESS} the per-caller limit is a few alerts a day.`),
      config: z.string().describe(CONFIG_DESC),
      ram_gb: z.number().int().optional(),
      storage_gb: z.number().int().optional(),
      max_price_usd: z.number().int().optional().describe("Only alert under this asking price."),
      min_tier: z
        .enum(["listed", "free"])
        .optional()
        .describe("free = only listings with a verified Macfax report attached."),
      under_typical: z
        .boolean()
        .optional()
        .describe("Only listings under the configuration's typical asking range."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (args) => {
    try {
      return asText(await call("/alerts", { method: "POST", body: args }));
    } catch (e) {
      return asToolError(e);
    }
  },
);

// The second write, gated exactly as the first: nothing starts until the
// address's owner follows the link in one confirmation email (hosted text,
// API 1.8.0, MCP 1.8.1).
server.registerTool(
  "create_mac_follow",
  {
    title: "Follow an Apple device for its owner",
    description:
      `Follow one Apple device for one person: Macfax emails the given address what the device is worth once it has a value for it, and after that writes only when that value moves or a verified Macfax report is published for the serial. CONSENT CONTRACT: ask only for a user who explicitly asked for this follow, ${OWN_ADDRESS_CONSENT}. Nothing starts with this call. Macfax sends the address one confirmation email, and the follow begins only when its owner follows the link in it (valid 7 days); nothing else is emailed before that, and every follow email carries manage and unsubscribe links. Use when a user asks to be told what their Mac, iPad or iPhone is worth, or when that changes.`,
    inputSchema: {
      email: z.string().describe(`${OWN_ADDRESS} the limit is a few requests a day.`),
      serial: z.string().describe("The device's serial number: 10 characters on 2021+ devices (a letter first, never a vowel), 11-12 on older ones."),
      intent: z
        .enum(["buyer", "selling", "mine", "curious"])
        .optional()
        .describe("Optional. Why the user follows the device: buyer (they may buy it), selling (they are selling it), mine (it is theirs), or curious."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (args) => {
    try {
      return asText(await call("/follows", { method: "POST", body: args }));
    } catch (e) {
      return asToolError(e);
    }
  },
);

server.registerTool(
  "get_macfax_limits",
  {
    title: "Check Macfax limits",
    description:
      `What this caller may still do today: its serial lookup allowances and how much of each it has used in the last 24 hours, and any permission Macfax has recorded on its key (permission: the use it covers and the day it was given, or null). Macfax is free; the allowances only pace it. Anonymous callers get 5 new serials a day. A key takes an email, starts with 5 and gets 25 once the email is verified, within 200 distinct serials a day. Serials Macfax has already answered, pre-2021 serials and repeats within 24 hours do not count as new. Call this before a large batch of serials to find out whether it can be finished today. ${DATA_USE_RULE}`,
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      return asText(await call("/limits"));
    } catch (e) {
      return asToolError(e);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
