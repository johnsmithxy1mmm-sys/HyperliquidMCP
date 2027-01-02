// Thin Apify Actor: proxies a request to the deployed HyperSignal MCP server
// and charges one pay-per-event unit per successful premium result. Fully
// self-contained (no monorepo build) — the analytics live on your server.
//
// Required env (set in the Actor's Environment variables on Apify):
//   MCP_SERVER_URL  e.g. https://hypersmash.fly.dev/mcp
//   MCP_API_KEY     a PRO key on your server (kept server-side; users never see it)
import { Actor } from "apify";
import { deliver } from "./deliver.js";
import { resolveTarget } from "./target.js";

const EXPORTED = [
  "hl_whale_flow_alerts",
  "hl_funding_screener",
  "hl_portfolio_risk",
  "hl_smart_money_score",
  "hl_whale_positions",
  "hl_polymarket_divergence",
];

await Actor.init();

try {
  const input = (await Actor.getInput()) ?? {};
  const tool = input.tool;
  const args = input.arguments ?? {};

  if (!tool || !EXPORTED.includes(tool)) {
    throw new Error(`input.tool must be one of: ${EXPORTED.join(", ")}. Got: ${JSON.stringify(tool)}`);
  }

  // A caller's own key may go to the caller's own URL; otherwise the env key
  // (hidden from public runs) only ever goes to the env URL.
  const { url, apiKey } = resolveTarget(input, process.env);
  if (!apiKey) {
    throw new Error(
      "API key required. Provide `mcpApiKey` in the input (secret field), or set MCP_API_KEY in the Actor's env vars.",
    );
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    // A hung MCP server must fail the run promptly, not stall it until the
    // Actor-level timeout bills dead time.
    signal: AbortSignal.timeout(60_000),
  });

  const json = await res.json();
  if (json.error) throw new Error(`MCP transport error: ${json.error.message}`);
  const result = json.result;
  if (result?.isError) {
    throw new Error(`Tool error: ${result.content?.[0]?.text ?? "unknown"}`);
  }

  const summary = result?.content?.[0]?.text ?? "";
  const data = result?.structuredContent ?? {};

  // Charges one pay-per-event unit first: an unpaid result is never stored.
  await deliver(Actor, { tool, summary, data });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  await Actor.pushData({ error: message });
  await Actor.fail(message);
}

await Actor.exit();
