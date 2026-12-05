// Worker entry: API routes go to the single Hub Durable Object, everything else is static UI.

import { Hub } from "./hub";
import type { Env } from "./env";

export { Hub };

const PAGE_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function isHubRoute(p: string, method: string): boolean {
  if (p === "/login") return method !== "GET" && method !== "HEAD";
  return (
    p === "/device/ws" ||
    p === "/logout" ||
    p === "/mcp" ||
    p === "/openapi.json" ||
    p.startsWith("/mcp/") ||
    p.startsWith("/api/") ||
    p.startsWith("/owner/api/") ||
    p.startsWith("/login/link/")
  );
}

async function asset(env: Env, req: Request, path?: string): Promise<Response> {
  const target = path ? new Request(new URL(path, req.url), { method: req.method, headers: req.headers }) : req;
  const res = await env.ASSETS.fetch(target);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(PAGE_HEADERS)) out.headers.set(k, v);
  const type = out.headers.get("Content-Type") ?? "";
  if (type.includes("text/html")) out.headers.set("Cache-Control", "no-store");
  return out;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    if (isHubRoute(p, req.method)) {
      const hub = env.HUB.get(env.HUB.idFromName("main"));
      return hub.fetch(req);
    }
    if (p === "/") return Response.redirect(new URL("/app", url).toString(), 302);
    if (p.startsWith("/p/")) return asset(env, req, "/pair");
    return asset(env, req);
  },
} satisfies ExportedHandler<Env>;
