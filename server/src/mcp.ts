// Model Context Protocol endpoint (Streamable HTTP, JSON responses only).
//
// "Dual-era" server:
//  - Modern clients (2026-07-28): stateless, every request carries `_meta`
//    protocol version + MCP-Protocol-Version / Mcp-Method / Mcp-Name headers.
//  - Legacy clients (2024-11-05 … 2025-11-25): `initialize` handshake first.
// We never mint sessions, never open SSE streams, and answer GET/DELETE with 405.

import { SERVER_VERSION } from "./util";
import { TOOLS, type ToolOutput } from "./tools";

export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ALL_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;
const PARSE_ERROR = -32700;

const SERVER_INFO = { name: "mano", title: "Mano (마노) phone control", version: SERVER_VERSION };

export const INSTRUCTIONS = `This server lets you operate the owner's spare Android phone(s) (apps like Coupang, Naver, Baemin, KakaoTalk) through the Mano agent app.
Multi-phone: call phone_list to see the paired phone names and online status. When multiple phones are connected to the account, pass phone="<name>" (or id) on phone_* calls; if this token is scoped to a single phone, omit phone.
Loop: phone_screen → decide → one action (phone_tap / phone_type / phone_scroll / phone_swipe / phone_open / phone_key) → read the element list the action returns (call phone_screen again whenever you need to see images). Element numbers always refer to the most recent list.
Lock screen: if the phone shows a lock screen (clock/date/lock icon) and needs unlocking, swipe up from bottom to top with phone_swipe first so the swipe lock clears or the unlock/PIN pad appears. Never guess or type PINs/passwords yourself — ask the owner with ask_owner if a secure lock remains.
Safety rules enforced on the phone: payment/checkout, money transfers, identity verification (본인인증), finance/auth apps and account deletion need the owner's approval on their own phone, and passwords can never be typed by the AI. When a tool result says APPROVAL REQUIRED, tell the user in one line that the owner must approve, then call wait_for_owner with the request id. Never try to work around an approval or a block (for example by tapping coordinates instead of the element). If the phone is offline or paused, stop and tell the user.
Use ask_owner when only the owner can decide (options, address, verification codes sent to their phone).`;

export interface McpHost {
  /** Run a tool for the AI agent. */
  callTool(name: string, args: Record<string, unknown>): Promise<ToolOutput>;
  isAllowedOrigin(origin: string): boolean;
}

type Json = Record<string, unknown>;

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Json;
}

function rpcResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });
}

function rpcError(status: number, id: RpcMessage["id"], code: number, message: string, data?: unknown): Response {
  const error: Json = { code, message };
  if (data !== undefined) error.data = data;
  const body: Json = { jsonrpc: "2.0", error };
  if (id !== undefined && id !== null) body.id = id;
  return rpcResponse(status, body);
}

/** Decodes the `=?base64?…?=` sentinel used for non-ASCII header values. */
export function decodeHeaderValue(v: string | null): string | null {
  if (v === null) return null;
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const bin = atob(m[1]);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

function toolList(): Json[] {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
  }));
}

async function callTool(host: McpHost, params: Json | undefined): Promise<{ result?: Json; error?: [number, string] }> {
  const name = typeof params?.name === "string" ? params.name : "";
  if (!TOOLS.some((t) => t.name === name)) return { error: [INVALID_PARAMS, `Unknown tool: ${name || "(missing)"}`] };
  const rawArgs = params?.arguments;
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Json) : {};
  const out = await host.callTool(name, args);
  const result: Json = { content: out.content };
  if (out.isError) result.isError = true;
  return { result };
}

/** Handles one JSON-RPC message. Returns null for notifications (→ 202). */
async function handleMessage(msg: RpcMessage, headers: Headers, host: McpHost): Promise<Response | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(400, msg?.id, INVALID_REQUEST, "Invalid JSON-RPC message");
  }
  const isNotification = !("id" in msg) || msg.id === undefined;
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, …

  const id = msg.id;
  const method = msg.method;
  const params = msg.params && typeof msg.params === "object" ? msg.params : undefined;
  const meta = (params?._meta && typeof params._meta === "object" ? params._meta : {}) as Json;
  const modernVersion = meta["io.modelcontextprotocol/protocolVersion"];
  const headerVersion = headers.get("MCP-Protocol-Version");

  // ---------- Legacy handshake ----------
  if (method === "initialize") {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
    return rpcResponse(200, {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      },
    });
  }

  // ---------- Modern (stateless, per-request metadata) ----------
  if (typeof modernVersion === "string") {
    if (headerVersion === null) {
      return rpcError(400, id, HEADER_MISMATCH, "Header mismatch: MCP-Protocol-Version header is required");
    }
    if (headerVersion !== modernVersion) {
      return rpcError(
        400,
        id,
        HEADER_MISMATCH,
        `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match body '${modernVersion}'`,
      );
    }
    const hMethod = headers.get("Mcp-Method");
    if (hMethod !== method) {
      return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: Mcp-Method '${hMethod ?? "(missing)"}' does not match body '${method}'`);
    }
    if (method === "tools/call" || method === "resources/read" || method === "prompts/get") {
      const bodyName = method === "resources/read" ? params?.uri : params?.name;
      const hName = decodeHeaderValue(headers.get("Mcp-Name"));
      if (hName === null || hName !== bodyName) {
        return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: Mcp-Name does not match body`);
      }
    }
    if (!MODERN_VERSIONS.includes(modernVersion)) {
      return rpcError(400, id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
        supported: ALL_VERSIONS,
        requested: modernVersion,
      });
    }
    const resultMeta = { "io.modelcontextprotocol/serverInfo": SERVER_INFO };
    switch (method) {
      case "server/discover":
        return rpcResponse(200, {
          jsonrpc: "2.0",
          id,
          result: {
            resultType: "complete",
            supportedVersions: ALL_VERSIONS,
            capabilities: { tools: {} },
            instructions: INSTRUCTIONS,
            ttlMs: 3_600_000,
            cacheScope: "private",
            _meta: resultMeta,
          },
        });
      case "tools/list":
        return rpcResponse(200, {
          jsonrpc: "2.0",
          id,
          result: { resultType: "complete", tools: toolList(), ttlMs: 3_600_000, cacheScope: "private", _meta: resultMeta },
        });
      case "tools/call": {
        const r = await callTool(host, params);
        if (r.error) return rpcError(200, id, r.error[0], r.error[1]);
        return rpcResponse(200, { jsonrpc: "2.0", id, result: { resultType: "complete", ...r.result, _meta: resultMeta } });
      }
      default:
        return rpcError(404, id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  // ---------- Legacy request after initialize ----------
  if (headerVersion !== null && MODERN_VERSIONS.includes(headerVersion)) {
    return rpcError(400, id, HEADER_MISMATCH, "Header mismatch: _meta io.modelcontextprotocol/protocolVersion is required");
  }
  if (headerVersion !== null && !LEGACY_VERSIONS.includes(headerVersion)) {
    return rpcError(400, id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: ALL_VERSIONS,
      requested: headerVersion,
    });
  }
  switch (method) {
    case "ping":
      return rpcResponse(200, { jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return rpcResponse(200, { jsonrpc: "2.0", id, result: { tools: toolList() } });
    case "tools/call": {
      const r = await callTool(host, params);
      if (r.error) return rpcError(200, id, r.error[0], r.error[1]);
      return rpcResponse(200, { jsonrpc: "2.0", id, result: r.result });
    }
    case "resources/list":
      return rpcResponse(200, { jsonrpc: "2.0", id, result: { resources: [] } });
    case "prompts/list":
      return rpcResponse(200, { jsonrpc: "2.0", id, result: { prompts: [] } });
    default:
      // HTTP 200 on purpose: legacy clients read 404 as "session expired".
      return rpcError(200, id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

export async function handleMcpHttp(req: Request, host: McpHost): Promise<Response> {
  const origin = req.headers.get("Origin");
  if (origin && !host.isAllowedOrigin(origin)) {
    return rpcError(403, null, INVALID_REQUEST, "Forbidden: Origin not allowed");
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...corsHeaders(origin) } });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return rpcError(400, null, PARSE_ERROR, "Parse error");
  }

  let res: Response;
  if (Array.isArray(body)) {
    // JSON-RPC batches were allowed in 2025-03-26 only; answer them element by element.
    const parts: unknown[] = [];
    for (const m of body) {
      const r = await handleMessage(m as RpcMessage, req.headers, host);
      if (r) parts.push(await r.json());
    }
    res = parts.length ? rpcResponse(200, parts) : new Response(null, { status: 202 });
  } else {
    res = (await handleMessage(body as RpcMessage, req.headers, host)) ?? new Response(null, { status: 202 });
  }
  if (origin) {
    for (const [k, v] of Object.entries(corsHeaders(origin))) res.headers.set(k, v);
  }
  return res;
}
