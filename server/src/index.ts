// Worker entry. Every account lives in its own Hub Durable Object; the router finds it from the
// account id that starts every secret (session cookie, AI token, phone token, pairing/login codes),
// or from the username on /login and /signup. Everything else is the static UI.

import { Hub } from "./hub";
import { Gate } from "./gate";
import { agentGuide } from "./guide";
import type { Env } from "./env";
import * as u from "./util";

export { Hub, Gate };

const SESSION_COOKIE = "__Host-sonbal";

const PAGE_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

async function asset(env: Env, req: Request, path?: string): Promise<Response> {
  const target = path ? new Request(new URL(path, req.url), { method: req.method, headers: req.headers }) : req;
  const res = await env.ASSETS.fetch(target);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(PAGE_HEADERS)) out.headers.set(k, v);
  const type = out.headers.get("Content-Type") ?? "";
  if (type.includes("text/html")) out.headers.set("Cache-Control", "no-store");
  return out;
}

/** Forwards to the account's Hub, with the account id in a header only the router sets. */
function toHub(env: Env, acct: string, req: Request, init?: { body?: BodyInit; headers?: Record<string, string> }): Promise<Response> {
  const headers = new Headers(req.headers);
  headers.delete("X-Mano-Acct");
  headers.delete("X-Mano-Form");
  headers.set("X-Mano-Acct", acct);
  for (const [k, v] of Object.entries(init?.headers ?? {})) headers.set(k, v);
  const fwd = new Request(req.url, {
    method: req.method,
    headers,
    redirect: "manual", // hand redirects (login → /app) back to the browser
    body: init?.body ?? (req.method === "GET" || req.method === "HEAD" ? undefined : req.body),
  });
  return env.HUB.get(env.HUB.idFromName("acct:" + acct)).fetch(fwd);
}

function unauthorized(): Response {
  return u.json({ error: "unauthorized" }, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="mano"' } });
}

/** Reads a login/sign-up form (urlencoded, multipart or JSON) into plain fields. */
async function readForm(req: Request): Promise<{ fields: Record<string, string>; form: boolean }> {
  const type = req.headers.get("Content-Type") ?? "";
  if (type.includes("application/json")) {
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(b ?? {})) if (typeof v === "string" || typeof v === "boolean") fields[k] = String(v);
    return { fields, form: false };
  }
  const f = await req.formData().catch(() => null);
  const fields: Record<string, string> = {};
  f?.forEach((v, k) => {
    if (typeof v === "string") fields[k] = v;
  });
  return { fields, form: true };
}

function formError(form: boolean, page: string, error: string, status: number): Response {
  return form
    ? new Response(null, { status: 303, headers: { Location: `${page}?error=${error}` } })
    : u.json({ error }, { status });
}

async function loginOrSignup(req: Request, env: Env, p: "/login" | "/signup" | "/account/delete"): Promise<Response> {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const { fields, form } = await readForm(req);
  const page = p === "/account/delete" ? "/account/delete" : "/login"; // login.js opens the sign-up form for sign-up errors
  const username = u.normalizeUsername(fields.username);
  if (!username) return formError(form, page, p === "/signup" ? "bad_username" : "wrong_password", p === "/signup" ? 400 : 401);
  if (p === "/signup") {
    if ((fields.password ?? "").length < 8) return formError(form, page, "weak_password", 400);
    if (fields.agree !== "1" && fields.agree !== "true") return formError(form, page, "must_agree", 400);
    if (env.SIGNUP_CODE && !(await u.safeEqual(fields.code ?? "", env.SIGNUP_CODE))) {
      return formError(form, page, "bad_code", 403);
    }
    const ip = req.headers.get("CF-Connecting-IP") ?? "local";
    const gate = env.GATE.get(env.GATE.idFromName("gate"));
    if (!(await gate.allowSignup(ip))) return formError(form, page, "too_many_signups", 429);
  }
  const acct = await u.acctFromUsername(username);
  return toHub(env, acct, req, {
    body: JSON.stringify({ username, password: fields.password ?? "" }),
    headers: { "Content-Type": "application/json", ...(form ? { "X-Mano-Form": "1" } : {}) },
  });
}

function bearerOrQuery(req: Request, url: URL): string | null {
  return u.bearerToken(req) ?? url.searchParams.get("token");
}

const APK_TYPE = "application/vnd.android.package-archive";
const APK_PROBE_MS = 10 * 60_000;
let apkProbe: { url: string; ok: boolean; at: number } | null = null;

/** Whether the configured download link answers (a private repository's release does not). Cached a few minutes. */
async function remoteApkAvailable(link: string): Promise<boolean> {
  const now = Date.now();
  if (apkProbe && apkProbe.url === link && now - apkProbe.at < APK_PROBE_MS) return apkProbe.ok;
  let ok = false;
  try {
    ok = (await fetch(link, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(5000) })).ok;
  } catch {
    ok = false;
  }
  apkProbe = { url: link, ok, at: now };
  return ok;
}

/** An APK the deploy workflow put into server/public, or null. */
async function bundledApk(env: Env, req: Request, url: URL, name: string): Promise<Response | null> {
  const head = req.method === "HEAD";
  const file = await env.ASSETS.fetch(new Request(new URL("/" + name, url), { method: head ? "HEAD" : "GET" }));
  if (!file.ok) return null;
  const out = new Response(head ? null : file.body, file);
  out.headers.set("Content-Type", APK_TYPE);
  out.headers.set("Content-Disposition", `attachment; filename="${name}"`);
  out.headers.set("Cache-Control", "no-cache");
  out.headers.set("X-Content-Type-Options", "nosniff");
  return out;
}

/**
 * The Android app, at one stable address for the pairing page and anyone sharing a link:
 * the APK bundled with this deployment (server/public/mano.apk, put there by the deploy workflow),
 * else the configured APK_URL if it answers, else the download page with a 404 that says the file is not ready.
 */
async function apkDownload(env: Env, req: Request, url: URL): Promise<Response> {
  const bundled = await bundledApk(env, req, url, "mano.apk");
  if (bundled) return bundled;
  const remote = (env.APK_URL ?? "").trim();
  let remoteOrigin = "";
  try {
    remoteOrigin = new URL(remote).origin;
  } catch {
    /* not a URL */
  }
  if (/^https:\/\//i.test(remote) && remoteOrigin !== url.origin && (await remoteApkAvailable(remote))) {
    return new Response(null, { status: 302, headers: { Location: remote, "Cache-Control": "no-store" } });
  }
  const page = await asset(env, req, "/download");
  return new Response(page.body, { status: 404, headers: page.headers });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    // Someone signed in goes straight to the console; a first visitor sees what Mano is.
    if (p === "/") {
      return u.acctOf(u.parseCookies(req)[SESSION_COOKIE])
        ? new Response(null, { status: 302, headers: { Location: "/app", "Cache-Control": "no-store" } })
        : asset(env, req, "/welcome");
    }
    if (p === "/api/info") {
      return u.json({
        name: "mano",
        version: u.SERVER_VERSION,
        signup: true,
        signupCode: !!env.SIGNUP_CODE,
        apkUrl: `${url.origin}/mano.apk`,
        playUrl: env.PLAY_URL ?? "",
        operator: env.OPERATOR_NAME ?? "",
        contact: env.CONTACT_EMAIL ?? "",
      });
    }
    if (p === "/mano.apk") return apkDownload(env, req, url);
    if (p === "/mano-unlock.apk") {
      const file = await bundledApk(env, req, url, "mano-unlock.apk");
      if (file) return file;
      const page = await asset(env, req, "/unlock"); // says the file is not ready
      return new Response(page.body, { status: 404, headers: page.headers });
    }
    if (p === "/download") return asset(env, req, "/download");
    if (p === "/login" && req.method !== "GET" && req.method !== "HEAD") return loginOrSignup(req, env, "/login");
    if (p === "/signup") return loginOrSignup(req, env, "/signup");
    if (p === "/account/delete" && req.method === "POST") return loginOrSignup(req, env, "/account/delete");
    if (p === "/account/delete") return asset(env, req, "/delete-account");
    if (p === "/privacy" || p === "/terms") return asset(env, req, p);
    if (p === "/api/v1/guide") {
      return new Response(agentGuide(url.origin), {
        headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
      });
    }
    if (p === "/openapi.json") return toHub(env, "public0000000000", req);

    // Owner console: the session cookie names the account.
    if (p === "/logout" || p.startsWith("/owner/api/")) {
      const acct = u.acctOf(u.parseCookies(req)[SESSION_COOKIE]);
      if (!acct) {
        return p === "/logout"
          ? new Response(null, { status: 303, headers: { Location: "/login" } })
          : u.json({ error: "login_required" }, { status: 401 });
      }
      return toHub(env, acct, req);
    }
    if (p.startsWith("/login/link/")) {
      const acct = u.acctOf(p.slice("/login/link/".length));
      return acct ? toHub(env, acct, req) : new Response(null, { status: 303, headers: { Location: "/login?error=link_expired" } });
    }

    // AI side: the token in the MCP path or the Authorization header names the account.
    if (p === "/mcp" || p.startsWith("/mcp/") || p.startsWith("/api/v1/")) {
      if (req.method === "OPTIONS") return toHub(env, "public0000000000", req);
      const token = p.startsWith("/mcp/") ? p.slice("/mcp/".length) : u.bearerToken(req);
      const acct = u.acctOf(token);
      if (!acct) {
        return p.startsWith("/mcp")
          ? new Response(
              JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: missing or wrong Mano token" } }),
              { status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="mano"' } },
            )
          : unauthorized();
      }
      return toHub(env, acct, req);
    }

    // Phone side.
    if (p === "/device/ws") {
      const acct = u.acctOf(bearerOrQuery(req, url));
      return acct ? toHub(env, acct, req) : new Response("unauthorized", { status: 401 });
    }
    if (p === "/api/device/pair") {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
      const text = await req.text();
      let code = "";
      try {
        code = String((JSON.parse(text) as { code?: unknown }).code ?? "");
      } catch {
        /* fall through */
      }
      const acct = u.acctOf(code);
      if (!acct) return u.json({ error: "invalid_or_expired_code" }, { status: 400 });
      return toHub(env, acct, req, { body: text, headers: { "Content-Type": "application/json" } });
    }
    if (p === "/api/device/agent") {
      const acct = u.acctOf(u.bearerToken(req));
      return acct ? toHub(env, acct, req) : u.json({ error: "unauthorized" }, { status: 401 });
    }
    if (p.startsWith("/api/")) return u.json({ error: "not_found" }, { status: 404 });

    if (p.startsWith("/p/")) return asset(env, req, "/pair");
    return asset(env, req);
  },
} satisfies ExportedHandler<Env>;
