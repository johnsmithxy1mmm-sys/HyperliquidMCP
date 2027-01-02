/** Shared by the market-data tests: a stand-in for the network, and one call of a tool through the real registry. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../src/config.js";
import { HyperliquidClient } from "../src/core/hlClient.js";
import { registerTool, type ToolContext, type ToolDef } from "../src/tools/registry.js";

export type Body = Record<string, any>;
export const HOUR = 3_600_000;
export const ADDRESS = `0x${"a".repeat(40)}`;

const realFetch = globalThis.fetch;
export const restoreFetch = (): void => {
  globalThis.fetch = realFetch;
};

/** Answers Info requests with `answer(body)`, and any GET with `get(url)`; a thrown error is a dead connection. */
export function fakeNetwork(answer: (body: Body) => unknown, get: (url: URL) => unknown = () => []): { sent: Body[]; urls: URL[] } {
  const seen: { sent: Body[]; urls: URL[] } = { sent: [], urls: [] };
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    let value: unknown;
    if (init?.body) {
      const body = JSON.parse(init.body) as Body;
      seen.sent.push(body);
      value = await answer(body);
    } else {
      const parsed = new URL(String(url));
      seen.urls.push(parsed);
      value = await get(parsed);
    }
    return value instanceof Response ? value : new Response(JSON.stringify(value ?? null), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return seen;
}

export const down = (): Response => new Response("down", { status: 503 });

export const client = (): HyperliquidClient =>
  new HyperliquidClient({
    infoBaseUrl: "http://hl.test/info", requestTimeoutMs: 1_000, maxRetries: 0, rateWeightPerMin: 1_000_000,
  } as unknown as Config);

export interface Outcome {
  data: any;
  text: string;
  isError: boolean;
  refunds: number;
}

/** One paid call through the registry: arguments, output schema and refund as in production. */
export async function callTool(
  def: ToolDef,
  args: object,
  hl: unknown = client(),
  { config = {}, signal }: { config?: object; signal?: AbortSignal } = {},
): Promise<Outcome> {
  let refunds = 0;
  let handler!: (args: object, extra: object) => Promise<any>;
  const server = { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer;
  registerTool(server, def, {
    mode: "http", subject: "client-a", hl, config: { requestTimeoutMs: 1_000, ...config },
    authorize: async () => ({ refund: () => { refunds++; } }),
  } as unknown as ToolContext);
  const result = await handler(z.object(def.inputSchema).parse(args), { signal });
  return { data: result.structuredContent, text: result.content.at(-1).text, isError: result.isError === true, refunds };
}

export const market = (name: string, px = "100", extra: Body = {}): [Body, Body] => [
  { name, szDecimals: 3, maxLeverage: 40, ...(extra.isDelisted ? { isDelisted: true } : {}) },
  { markPx: px, midPx: px, prevDayPx: px, funding: "0", oraclePx: px, openInterest: "10", dayNtlVlm: "0", ...extra },
];

export const meta = (rows: Array<[Body, Body]>, collateralToken = 0): unknown => [
  { universe: rows.map(([m]) => m), collateralToken },
  rows.map(([, c]) => c),
];
