// End-to-end test: runs the Worker locally with `wrangler dev`, connects a fake phone over
// WebSocket, and drives it through MCP (legacy + 2026-07-28), REST and the owner console API.
//
//   npm test
//
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import WebSocket from "ws";
import * as ece from "http_ece";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = "test-password-123";
// 1x1 white JPEG
const TINY_JPEG =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

let wrangler;
let persistDir;
let cookie = "";
let agentToken = "";
let deviceToken = "";
let phone; // fake phone websocket
const phoneLog = [];
let pushServer;
const pushHits = [];

// ---------------------------------------------------------------- helpers

async function waitForServer() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/info`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not start");
}

async function owner(path, body, { csrf = true } = {}) {
  const headers = { Cookie: cookie };
  const opts = { headers };
  if (body !== undefined) {
    opts.method = "POST";
    headers["Content-Type"] = "application/json";
    if (csrf) headers["X-Sonbal"] = "1";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}/owner/api/${path}`, opts);
  return { status: res.status, body: await res.json().catch(() => null), res };
}

let rpcId = 1;
async function legacyRpc(method, params, { token = agentToken, path = `/mcp/${token}`, headers = {} } = {}) {
  const body = { jsonrpc: "2.0", id: rpcId++, method };
  if (params !== undefined) body.params = params;
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const MODERN = "2026-07-28";
function modernMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}
async function modernRpc(method, params = {}, { headers, meta = modernMeta() } = {}) {
  const body = { jsonrpc: "2.0", id: rpcId++, method, params: { ...params, _meta: meta } };
  const h = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${agentToken}`,
    "MCP-Protocol-Version": meta["io.modelcontextprotocol/protocolVersion"],
    "Mcp-Method": method,
  };
  if (method === "tools/call") h["Mcp-Name"] = params.name;
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { ...h, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function screen(extra = {}) {
  return {
    app: { pkg: "com.coupang.mobile", label: "쿠팡" },
    w: 540,
    h: 1200,
    kb: false,
    els: [
      { i: 1, k: "in", t: "", h: "쿠팡에서 검색하세요!", x: 270, y: 60, f: "F" },
      { i: 2, k: "btn", t: "장바구니", x: 500, y: 60 },
      { i: 3, k: "btn", t: "12,900원 결제하기", x: 270, y: 1150 },
      { i: 4, k: "scroll", x: 270, y: 600, w: 540, hh: 1000 },
      { i: 5, k: "chk", t: "전체선택", x: 40, y: 200, f: "C" },
    ],
    ...extra,
  };
}

// Fake phone: answers commands like the Android app would.
function connectPhone() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace("http", "ws")}/device/ws`, {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    ws.on("unexpected-response", (_req, res) => reject(new Error(`ws rejected ${res.statusCode}`)));
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      phoneLog.push(msg);
      if (msg.t === "welcome") {
        ws.send(
          JSON.stringify({
            t: "hello",
            device: { model: "SM-G960N", manufacturer: "samsung", android: "10", sdk: 29, app: "0.1.0", screenshot: "accessibility" },
            paused: false,
            app: { pkg: "com.coupang.mobile", label: "쿠팡" },
            battery: 88,
            charging: true,
            screenOn: true,
          }),
        );
        resolve(ws);
        return;
      }
      if (msg.t === "cmd") {
        const reply = (r) => ws.send(JSON.stringify({ t: "res", id: msg.id, ...r }));
        const a = msg.args || {};
        switch (msg.action) {
          case "status":
            return reply({ ok: true, data: { battery: 88, charging: true, screenOn: true, app: { pkg: "com.coupang.mobile", label: "쿠팡" } } });
          case "screen":
            return reply({ ok: true, data: screen(a.screenshot ? { shot: TINY_JPEG } : {}) });
          case "wait":
            return reply({ ok: true, data: screen() });
          case "tap":
            if (msg.origin === "agent" && a.element === 3) {
              return reply({
                ok: false,
                code: "APPROVAL_REQUIRED",
                error: "approval required",
                approval: { id: "appr0001", category: "payment", reason: "결제 버튼이에요: \"12,900원 결제하기\"", title: "쿠팡 · 12,900원 결제하기 누르기" },
                data: { screen: screen({ shot: TINY_JPEG }) },
              });
            }
            return reply({ ok: true, data: { message: `Tapped ${a.element ? "#" + a.element : `(${a.x},${a.y})`}.`, screen: screen() } });
          case "type":
            if (msg.origin === "agent" && /password/i.test(a.text)) {
              return reply({ ok: false, code: "BLOCKED", error: "Passwords can never be typed by the AI." });
            }
            return reply({ ok: true, data: { message: `Typed ${a.text.length} characters.`, screen: screen() } });
          case "apps":
            return reply({ ok: true, data: { apps: [{ label: "쿠팡", pkg: "com.coupang.mobile" }, { label: "네이버", pkg: "com.nhn.android.search" }] } });
          default:
            return reply({ ok: true, data: { message: `${msg.action} done`, screen: screen() } });
        }
      }
      if (msg.t === "approval") {
        setTimeout(() => {
          ws.send(JSON.stringify({ t: "approval_done", id: msg.id, ok: msg.approve, message: msg.approve ? "Tapped \"12,900원 결제하기\"." : "Cancelled." }));
        }, 200);
      }
    });
  });
}

// ---------------------------------------------------------------- lifecycle

before(async () => {
  persistDir = mkdtempSync(join(tmpdir(), "sonbal-e2e-"));
  pushServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      pushHits.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201).end();
    });
  });
  await new Promise((r) => pushServer.listen(0, "127.0.0.1", r));

  wrangler = spawn(
    "npx",
    [
      "wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1",
      "--persist-to", persistDir,
      "--log-level", "warn", "--show-interactive-dev-session=false", "--inspector-port", String(PORT + 1000),
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group, so after() can stop wrangler *and* workerd
      env: { ...process.env, NO_D1_WARNING: "true", WRANGLER_SEND_METRICS: "false" },
    },
  );
  let out = "";
  wrangler.stdout.on("data", (d) => (out += d));
  wrangler.stderr.on("data", (d) => (out += d));
  wrangler.on("exit", (code) => {
    if (code) console.error("wrangler exited", code, out.slice(-3000));
  });
  await waitForServer();
});

after(async () => {
  try { phone?.close(); } catch {}
  pushServer?.close();
  if (wrangler) {
    try {
      process.kill(-wrangler.pid, "SIGTERM");
    } catch {}
    wrangler.stdout.destroy();
    wrangler.stderr.destroy();
    await new Promise((r) => setTimeout(r, 500));
  }
  rmSync(persistDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- tests

test("static pages and security headers", async () => {
  let r = await fetch(`${BASE}/`, { redirect: "manual" });
  assert.equal(r.status, 200, "a first visitor sees the introduction");
  assert.match(await r.text(), /무료로 시작하기/);
  r = await fetch(`${BASE}/app`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /마노/);
  assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  r = await fetch(`${BASE}/p/abcdefghijklmnopqrstuvwxyz`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /공기계 연결/);
  r = await fetch(`${BASE}/login`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /가입하기/);
  r = await fetch(`${BASE}/api/info`);
  const info = await r.json();
  assert.equal(info.signup, true);
  assert.equal(info.signupCode, false);
  assert.equal(info.apkUrl, `${BASE}/mano.apk`);
  r = await fetch(`${BASE}/download`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /마노 앱 받기/);
  // The app: the APK bundled by the deploy workflow, a working APK_URL, or the download page saying it is not ready.
  r = await fetch(`${BASE}/mano.apk`, { redirect: "manual" });
  assert.ok([200, 302, 404].includes(r.status), `mano.apk answered ${r.status}`);
  if (r.status === 200) assert.equal(r.headers.get("content-type"), "application/vnd.android.package-archive");
  if (r.status === 404) assert.match(await r.text(), /설치 파일이 아직 준비되지 않았어요/);
});

test("the self-unlocking build is offered only behind its warning", async () => {
  const page = await (await fetch(`${BASE}/unlock`)).text();
  assert.match(page, /남이 잠긴 폰까지 열고/);
  assert.match(page, /id="get"[^>]* disabled/);
  const r = await fetch(`${BASE}/mano-unlock.apk`, { redirect: "manual" });
  if (r.status === 200) assert.equal(r.headers.get("content-type"), "application/vnd.android.package-archive");
  else {
    assert.equal(r.status, 404);
    assert.match(await r.text(), /설치 파일이 아직 준비되지 않았어요/);
  }
  assert.doesNotMatch(await (await fetch(`${BASE}/download`)).text(), /mano-unlock\.apk/, "no direct link past the warning");
});

test("the pairing page opens the installed app (same package as the Android build)", async () => {
  const gradle = readFileSync(join(ROOT, "..", "android", "app", "build.gradle.kts"), "utf8");
  const appId = /applicationId\s*=\s*"([^"]+)"/.exec(gradle)[1];
  const js = await (await fetch(`${BASE}/assets/pair.js`)).text();
  assert.match(js, new RegExp(`const PACKAGE = "${appId.replace(/\./g, "\\.")}"`), `pair.js must name ${appId}`);
});

test("sign-up, login, CSRF and session", async () => {
  let r = await fetch(`${BASE}/owner/api/state`);
  assert.equal(r.status, 401);
  const json = (path, body) =>
    fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  // sign-up rules
  assert.equal((await json("/signup", { username: "a", password: PASSWORD, agree: true })).status, 400, "username too short");
  assert.equal((await json("/signup", { username: "tester", password: "short", agree: true })).status, 400, "password too short");
  assert.equal((await json("/signup", { username: "tester", password: PASSWORD })).status, 400, "terms must be accepted");
  // form sign-up logs straight in
  r = await fetch(`${BASE}/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `username=Tester&password=${encodeURIComponent(PASSWORD)}&agree=1`,
    redirect: "manual",
  });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/app");
  assert.match(r.headers.get("set-cookie"), /__Host-sonbal=/);
  // the same username cannot be taken twice (usernames are case-insensitive)
  r = await json("/signup", { username: "TESTER", password: "another-password", agree: true });
  assert.equal(r.status, 409);
  // login: wrong password, unknown user, then right
  assert.equal((await json("/login", { username: "tester", password: "nope-nope-nope" })).status, 401);
  assert.equal((await json("/login", { username: "nobody_here", password: PASSWORD })).status, 401);
  r = await fetch(`${BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `username=tester&password=${encodeURIComponent(PASSWORD)}`,
    redirect: "manual",
  });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/app");
  const setCookie = r.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  cookie = setCookie.split(";")[0];

  r = await fetch(`${BASE}/`, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/app", "signed in: straight to the console");

  const s = await owner("state");
  assert.equal(s.status, 200);
  assert.equal(s.body.device, null);
  assert.equal(s.body.account.username, "tester");
  assert.equal(s.body.ai.firstSeen, null, "no AI has used the token yet");
  assert.match(s.body.agent.mcpUrl, /\/mcp\/[A-Za-z0-9_-]{59}$/);
  agentToken = s.body.agent.token;
  // every secret starts with the account id
  assert.equal(agentToken.slice(0, 16), cookie.split("=")[1].slice(0, 16));

  const noCsrf = await owner("pause", { paused: true }, { csrf: false });
  assert.equal(noCsrf.status, 403);
});

test("accounts are isolated from each other", async () => {
  const r = await fetch(`${BASE}/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "other_user", password: "other-password-1", agree: true }),
  });
  assert.equal(r.status, 200);
  const otherCookie = r.headers.get("set-cookie").split(";")[0];
  const st = await (await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: otherCookie } })).json();
  assert.equal(st.account.username, "other_user");
  assert.notEqual(st.agent.token, agentToken);
  assert.notEqual(st.agent.token.slice(0, 16), agentToken.slice(0, 16));
  // the other account's AI token cannot reach this account, and a forged token with this account's prefix fails
  const forged = agentToken.slice(0, 16) + st.agent.token.slice(16);
  let x = await legacyRpc("tools/list", undefined, { token: forged });
  assert.equal(x.status, 401);
  x = await legacyRpc("tools/list", undefined, { token: st.agent.token });
  assert.equal(x.status, 200, "each account's own token works");
  // a cookie with a swapped account prefix is not a session anywhere
  const swapped = `__Host-sonbal=${agentToken.slice(0, 16)}${otherCookie.split("=")[1].slice(16)}`;
  assert.equal((await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: swapped } })).status, 401);
});

test("password change logs out other sessions", async () => {
  const login = () =>
    fetch(`${BASE}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "other_user", password: "other-password-1" }),
    });
  const a = (await login()).headers.get("set-cookie").split(";")[0];
  const b = (await login()).headers.get("set-cookie").split(";")[0];
  const change = (c, body) =>
    fetch(`${BASE}/owner/api/password`, {
      method: "POST",
      headers: { Cookie: c, "Content-Type": "application/json", "X-Sonbal": "1" },
      body: JSON.stringify(body),
    });
  assert.equal((await change(a, { current: "wrong-one-xx", next: "new-password-2" })).status, 403);
  assert.equal((await change(a, { current: "other-password-1", next: "new-password-2" })).status, 200);
  assert.equal((await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: a } })).status, 200, "this device stays in");
  assert.equal((await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: b } })).status, 401, "other devices are out");
  assert.equal((await login()).status, 401, "old password no longer works");
});

test("MCP rejects bad tokens, origins and GET", async () => {
  let r = await legacyRpc("tools/list", undefined, { path: "/mcp/wrong-token" });
  assert.equal(r.status, 401);
  r = await legacyRpc("tools/list", undefined, { path: "/mcp", headers: { Authorization: "Bearer nope" } });
  assert.equal(r.status, 401);
  r = await legacyRpc("tools/list", undefined, { headers: { Origin: "https://evil.example" } });
  assert.equal(r.status, 403);
  const g = await fetch(`${BASE}/mcp/${agentToken}`);
  assert.equal(g.status, 405);
});

test("pairing: one-time code, device token, websocket", async () => {
  const p = await owner("pair", {});
  assert.equal(p.status, 200);
  const code = p.body.url.split("/p/")[1];
  assert.ok(code.length >= 30);
  const qr = await fetch(`${BASE}/owner/api/qr?text=${encodeURIComponent(p.body.url)}`, { headers: { Cookie: cookie } });
  assert.equal(qr.headers.get("content-type"), "image/svg+xml");
  assert.match(await qr.text(), /<svg/);

  let r = await fetch(`${BASE}/api/device/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "bogus-code-123456", device: {} }) });
  assert.equal(r.status, 400);
  r = await fetch(`${BASE}/api/device/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, device: { model: "SM-G960N", manufacturer: "samsung", android: "10" } }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.token.length >= 43);
  deviceToken = j.token;
  // the phone app can show how to connect an AI (with its own per-phone token)
  const ai = await (await fetch(`${BASE}/api/device/agent`, { headers: { Authorization: "Bearer " + deviceToken } })).json();
  assert.ok(ai.token.length >= 43);
  assert.notEqual(ai.token, agentToken, "each phone has its own dedicated AI token");
  assert.equal(ai.deviceId, j.deviceId);
  assert.equal(ai.deviceName, j.deviceName);
  assert.match(ai.mcpUrl, /\/mcp\//);
  assert.match(ai.pickleBrief, /<MANO_TOKEN>/);
  assert.match(ai.pickleBrief, /스와이프/);
  assert.match(ai.rolePrompt, /스와이프/);
  assert.ok(!ai.pickleBrief.includes(ai.token));
  r = await fetch(`${BASE}/api/device/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, device: {} }) });
  assert.equal(r.status, 400, "pairing codes are single use");

  // wrong device token is refused
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${BASE.replace("http", "ws")}/device/ws`, { headers: { Authorization: "Bearer wrong" } });
        ws.on("unexpected-response", (_q, res) => reject(new Error(String(res.statusCode))));
        ws.on("open", () => resolve());
        ws.on("error", reject);
      }),
    /401/,
  );

  phone = await connectPhone();
  await new Promise((r) => setTimeout(r, 300));
  const s = await owner("state");
  assert.equal(s.body.device.online, true);
  assert.equal(s.body.device.info.model, "SM-G960N");
  assert.equal(s.body.devices.length, 1);
  assert.equal(s.body.devices[0].agent.token, ai.token);
  assert.equal(s.body.phone.battery, 88);
});

test("MCP legacy handshake + tools", async () => {
  let r = await legacyRpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "legacy", version: "1" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.protocolVersion, "2025-06-18");
  assert.ok(r.body.result.capabilities.tools);
  assert.match(r.body.result.instructions, /wait_for_owner/);
  assert.match(r.body.result.instructions, /swipe up/i);
  // The console's setup shows "AI connected" as soon as a connector reaches the account.
  const seen = (await owner("state")).body.ai;
  assert.equal(typeof seen.firstSeen, "number");
  assert.ok(seen.lastSeen >= seen.firstSeen);

  const n = await fetch(`${BASE}/mcp/${agentToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(n.status, 202);

  r = await legacyRpc("tools/list", {}, { headers: { "MCP-Protocol-Version": "2025-06-18" } });
  const names = r.body.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "phone_list", "phone_status", "phone_screen", "phone_tap", "phone_type", "phone_scroll", "phone_swipe",
    "phone_key", "phone_open", "phone_list_apps", "phone_wait", "ask_owner", "wait_for_owner",
  ]);

  r = await legacyRpc("tools/call", { name: "phone_screen", arguments: {} }, { headers: { "MCP-Protocol-Version": "2025-06-18" } });
  const content = r.body.result.content;
  assert.equal(content[0].type, "text");
  assert.match(content[0].text, /App: 쿠팡 \(com\.coupang\.mobile\)/);
  assert.match(content[0].text, /\[3\] button "12,900원 결제하기" @\(270,1150\)/);
  assert.match(content[0].text, /\[1\] input \(empty\) hint="쿠팡에서 검색하세요!" @\(270,60\) focused/);
  assert.match(content[0].text, /\[5\] checkbox "전체선택" @\(40,200\) checked/);
  assert.equal(content[1].type, "image");
  assert.equal(content[1].mimeType, "image/jpeg");

  r = await legacyRpc("tools/call", { name: "no_such_tool", arguments: {} });
  assert.equal(r.body.error.code, -32602);
  r = await legacyRpc("ping", {});
  assert.deepEqual(r.body.result, {});
  r = await legacyRpc("bogus/method", {});
  assert.equal(r.status, 200);
  assert.equal(r.body.error.code, -32601);

  // 2025-03-26 clients send no version header; batches still work
  const b = await fetch(`${BASE}/mcp/${agentToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 900, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]),
  });
  const bj = await b.json();
  assert.equal(bj.length, 1);
  assert.equal(bj[0].id, 900);
});

test("MCP 2026-07-28 stateless requests", async () => {
  let r = await modernRpc("server/discover");
  assert.equal(r.status, 200);
  assert.equal(r.body.result.resultType, "complete");
  assert.ok(r.body.result.supportedVersions.includes("2026-07-28"));
  assert.ok(r.body.result.supportedVersions.includes("2025-06-18"));
  assert.equal(typeof r.body.result.ttlMs, "number");
  assert.equal(r.body.result._meta["io.modelcontextprotocol/serverInfo"].name, "mano");

  r = await modernRpc("tools/list");
  assert.equal(r.body.result.tools.length, 13);
  assert.equal(r.body.result.cacheScope, "private");

  r = await modernRpc("tools/call", { name: "phone_tap", arguments: { element: 2 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.resultType, "complete");
  assert.match(r.body.result.content[0].text, /Tapped #2\./);
  assert.match(r.body.result.content[0].text, /\[2\] button "장바구니"/);

  // Non-ASCII names use the base64 sentinel; a wrong name is a mismatch.
  r = await modernRpc("tools/call", { name: "phone_key", arguments: { key: "back" } }, { headers: { "Mcp-Name": "=?base64?cGhvbmVfa2V5?=" } });
  assert.equal(r.status, 200);
  r = await modernRpc("tools/call", { name: "phone_key", arguments: { key: "back" } }, { headers: { "Mcp-Name": "phone_tap" } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32020);

  r = await modernRpc("tools/list", {}, { headers: { "Mcp-Method": "tools/call" } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32020);

  r = await modernRpc("tools/list", {}, { headers: { "MCP-Protocol-Version": "2025-11-25" } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32020);

  const meta = { ...modernMeta(), "io.modelcontextprotocol/protocolVersion": "2099-01-01" };
  r = await modernRpc("tools/list", {}, { meta });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32022);
  assert.deepEqual(r.body.error.data.requested, "2099-01-01");
  assert.ok(r.body.error.data.supported.includes("2026-07-28"));

  r = await modernRpc("resources/subscribe-nope");
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, -32601);
});

test("payment tap needs owner approval, then runs", async () => {
  let r = await modernRpc("tools/call", { name: "phone_tap", arguments: { element: 3 } });
  const t = r.body.result.content[0].text;
  assert.match(t, /APPROVAL REQUIRED — request_id: appr0001/);
  assert.equal(r.body.result.isError, undefined);
  assert.equal(r.body.result.content.length, 1, "the AI does not get the owner's approval screenshot");

  const s = await owner("state");
  const req = s.body.requests.find((x) => x.id === "appr0001");
  assert.equal(req.status, "pending");
  assert.equal(req.category, "payment");
  assert.equal(req.hasShot, true);
  const shot = await fetch(`${BASE}/owner/api/requests/appr0001/shot`, { headers: { Cookie: cookie } });
  assert.equal(shot.headers.get("content-type"), "image/jpeg");

  r = await modernRpc("tools/call", { name: "wait_for_owner", arguments: { request_id: "appr0001", timeout_seconds: 1 } });
  assert.match(r.body.result.content[0].text, /status: pending/);

  // Owner approves while the AI is waiting.
  const waiting = modernRpc("tools/call", { name: "wait_for_owner", arguments: { request_id: "appr0001", timeout_seconds: 15 } });
  await new Promise((res) => setTimeout(res, 300));
  const d = await owner("requests/appr0001", { decision: "approve" });
  assert.equal(d.status, 200);
  assert.equal(d.body.status, "approved");
  r = await waiting;
  assert.match(r.body.result.content[0].text, /status: done/);
  assert.match(r.body.result.content[0].text, /result: Tapped "12,900원 결제하기"\./);
  assert.ok(phoneLog.some((m) => m.t === "approval" && m.id === "appr0001" && m.approve === true));

  const again = await owner("requests/appr0001", { decision: "approve" });
  assert.equal(again.status, 409);
});

test("blocked actions are reported as errors", async () => {
  const r = await modernRpc("tools/call", { name: "phone_type", arguments: { text: "my password 1234" } });
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /^🚫 BLOCKED:/);
});

test("ask_owner / wait_for_owner round trip", async () => {
  let r = await modernRpc("tools/call", { name: "ask_owner", arguments: { question: "인증번호 6자리를 알려주세요", options: ["취소"] } });
  const id = /request_id: ([a-z0-9]+)/.exec(r.body.result.content[0].text)[1];
  const s = await owner("state");
  const q = s.body.requests.find((x) => x.id === id);
  assert.equal(q.kind, "question");
  assert.deepEqual(q.options, ["취소"]);
  let bad = await owner(`requests/${id}`, { decision: "answer", answer: "  " });
  assert.equal(bad.status, 400);
  const d = await owner(`requests/${id}`, { decision: "answer", answer: "482913" });
  assert.equal(d.body.status, "answered");
  r = await modernRpc("tools/call", { name: "wait_for_owner", arguments: { request_id: id, timeout_seconds: 2 } });
  assert.match(r.body.result.content[0].text, /status: answered/);
  assert.match(r.body.result.content[0].text, /answer: 482913/);
  r = await modernRpc("tools/call", { name: "wait_for_owner", arguments: { request_id: "zzzzzzzz" } });
  assert.equal(r.body.result.isError, true);
});

test("owner pause blocks the AI but not the owner", async () => {
  await owner("pause", { paused: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(phoneLog.some((m) => m.t === "set" && m.paused === true));
  let r = await modernRpc("tools/call", { name: "phone_screen", arguments: {} });
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /PAUSED BY OWNER/);
  const c = await owner("control", { action: "screen", args: { screenshot: true } });
  assert.equal(c.body.ok, true);
  assert.equal(c.body.data.shot, TINY_JPEG);
  const status = await modernRpc("tools/call", { name: "phone_status", arguments: {} });
  assert.match(status.body.result.content[0].text, /"paused_by_owner_console":true/);
  await owner("pause", { paused: false });
  r = await modernRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false } });
  assert.equal(r.body.result.isError, undefined);
  assert.equal(r.body.result.content.length, 1);
  const bad = await owner("control", { action: "format_phone", args: {} });
  assert.equal(bad.status, 400);
});

test("REST API + OpenAPI", async () => {
  let r = await fetch(`${BASE}/api/v1/tools`);
  assert.equal(r.status, 401);
  r = await fetch(`${BASE}/api/v1/tools`, { headers: { Authorization: `Bearer ${agentToken}` } });
  assert.equal((await r.json()).tools.length, 13);
  r = await fetch(`${BASE}/api/v1/tools/phone_list_apps`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: "쿠" }),
  });
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.match(j.text, /쿠팡 — com\.coupang\.mobile/);
  assert.equal(j.data.apps.length, 2);
  r = await fetch(`${BASE}/api/v1/tools/phone_screen`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
    body: "{}",
  });
  const sj = await r.json();
  assert.equal(sj.data.image.mimeType, "image/jpeg");
  assert.equal(sj.data.screen.els.length, 5);
  // Screenshots come as a short-lived link (chat agents can't take 100 KB of base64), bytes on request.
  assert.equal(sj.data.image.data, undefined);
  assert.match(sj.data.image.url, /\/api\/v1\/screenshots\/[A-Za-z0-9_-]+\.jpg$/);
  r = await fetch(sj.data.image.url);
  assert.equal(r.status, 401, "screenshot links need the token too");
  r = await fetch(sj.data.image.url, { headers: { Authorization: `Bearer ${agentToken}` } });
  assert.equal(r.headers.get("content-type"), "image/jpeg");
  assert.equal(Buffer.from(await r.arrayBuffer()).toString("base64"), TINY_JPEG);
  r = await fetch(`${BASE}/api/v1/tools/phone_screen?inline_image=1`, {
    method: "POST",
    headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal((await r.json()).data.image.data, TINY_JPEG);

  // Agents that are set up by pasting a guide into their chat (e.g. Pickle).
  r = await fetch(`${BASE}/api/v1/guide`);
  assert.equal(r.status, 200, "the guide is readable before the agent has the token");
  const guide = await r.text();
  assert.match(guide, /Authorization: Bearer <MANO_TOKEN>/);
  assert.match(guide, /APPROVAL REQUIRED/);
  assert.match(guide, /스와이프/);
  assert.ok(!guide.includes(agentToken), "the guide never contains the token");
  r = await fetch(`${BASE}/api/v1/health`);
  assert.equal(r.status, 401);
  r = await fetch(`${BASE}/api/v1/health`, { headers: { Authorization: `Bearer ${agentToken}` } });
  const h = await r.json();
  assert.equal(h.ok, true);
  assert.equal(h.phone.online, true);
  assert.equal(h.phone.app, "쿠팡");
  r = await fetch(`${BASE}/api/v1/nope`, { headers: { Authorization: `Bearer ${agentToken}` } });
  assert.equal(r.status, 404);
  r = await fetch(`${BASE}/openapi.json`);
  const spec = await r.json();
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/api/v1/tools/phone_tap"].post);
  assert.ok(spec.paths["/api/v1/tools/phone_list"].post);
});

test("web push is encrypted for the subscriber (RFC 8291) and VAPID-signed", async () => {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const b64u = (b) => Buffer.from(b).toString("base64url");
  const endpoint = `http://127.0.0.1:${pushServer.address().port}/push/device-1`;
  const sub = { endpoint, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } };
  let r = await owner("push/subscribe", { subscription: sub });
  assert.equal(r.status, 200);
  const { body: keyBody } = await owner("push/key");

  pushHits.length = 0;
  r = await owner("push/test", {});
  assert.equal(r.status, 200);
  assert.equal(pushHits.length, 1);
  const hit = pushHits[0];
  assert.equal(hit.headers["content-encoding"], "aes128gcm");
  assert.ok(Number(hit.headers.ttl) > 0);

  const plain = ece.decrypt(hit.body, { version: "aes128gcm", privateKey: ecdh, authSecret: b64u(auth) });
  const payload = JSON.parse(plain.toString("utf8"));
  assert.equal(payload.title, "마노 테스트 알림");
  assert.equal(payload.url, "/app");

  // Authorization: vapid t=<jwt>, k=<public key>
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(hit.headers.authorization);
  assert.ok(m, hit.headers.authorization);
  assert.equal(m[2], keyBody.publicKey);
  const [h, p, sig] = m[1].split(".");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.equal(claims.aud, new URL(endpoint).origin);
  const pub = Buffer.from(keyBody.publicKey, "base64url");
  const jwk = { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
  const verifier = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const ok = crypto.verify("sha256", Buffer.from(`${h}.${p}`), { key: verifier, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  assert.equal(ok, true, "VAPID signature verifies");

  // A new approval request notifies the owner too.
  pushHits.length = 0;
  await modernRpc("tools/call", { name: "ask_owner", arguments: { question: "어떤 색으로 살까요?" } });
  await new Promise((res) => setTimeout(res, 500));
  assert.equal(pushHits.length, 1);
  const q = JSON.parse(ece.decrypt(pushHits[0].body, { version: "aes128gcm", privateKey: ecdh, authSecret: b64u(auth) }).toString());
  assert.equal(q.title, "마노: AI가 물어봐요");
  assert.match(q.url, /^\/app#req-/);
});

test("login link for a second device", async () => {
  const r = await owner("login-link", {});
  const path = new URL(r.body.url).pathname;
  let g = await fetch(`${BASE}${path}`);
  assert.match(await g.text(), /이 기기에서 로그인/);
  g = await fetch(`${BASE}${path}`); // GET twice does not consume it
  assert.match(await g.text(), /이 기기에서 로그인/);
  const p = await fetch(`${BASE}${path}`, { method: "POST", redirect: "manual" });
  assert.equal(p.status, 303);
  assert.match(p.headers.get("set-cookie"), /__Host-sonbal=/);
  const again = await fetch(`${BASE}${path}`, { method: "POST", redirect: "manual" });
  assert.match(again.headers.get("location"), /link_expired/);
});

test("rotating the AI token cuts off the old MCP URL", async () => {
  const old = agentToken;
  const r = await owner("agent-token", {});
  agentToken = r.body.token;
  assert.notEqual(agentToken, old);
  let x = await legacyRpc("tools/list", {}, { path: `/mcp/${old}` });
  assert.equal(x.status, 401);
  x = await legacyRpc("tools/list", {}, { path: `/mcp/${agentToken}` });
  assert.equal(x.status, 200);
});

test("unpairing closes the phone connection", async () => {
  const closed = new Promise((resolve) => phone.on("close", (code) => resolve(code)));
  const r = await owner("unpair", {});
  assert.equal(r.status, 200);
  assert.equal(await closed, 4001);
  const s = await owner("state");
  assert.equal(s.body.device, null);
  const t = await modernRpc("tools/call", { name: "phone_screen", arguments: {} });
  assert.match(t.body.result.content[0].text, /PHONE OFFLINE/);
});

test("privacy policy, terms and account deletion", async () => {
  for (const [path, text] of [["/privacy", /개인정보처리방침/], ["/terms", /이용약관/], ["/account/delete", /계정 삭제/]]) {
    const r = await fetch(`${BASE}${path}`);
    assert.equal(r.status, 200, path);
    assert.match(await r.text(), text);
  }
  const json = (path, body, headers = {}) =>
    fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  // web deletion page: wrong password keeps the account, right password deletes it
  let r = await json("/signup", { username: "leaver", password: "leaver-pass-1", agree: true });
  assert.equal(r.status, 200);
  const c = r.headers.get("set-cookie").split(";")[0];
  r = await json("/account/delete", { username: "leaver", password: "nope-nope-nope" });
  assert.equal(r.status, 401);
  assert.equal((await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: c } })).status, 200);
  r = await fetch(`${BASE}/account/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "username=leaver&password=leaver-pass-1",
    redirect: "manual",
  });
  assert.equal(r.status, 303);
  assert.match(r.headers.get("location"), /done=1/);
  assert.equal((await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: c } })).status, 401, "sessions are gone");
  assert.equal((await json("/login", { username: "leaver", password: "leaver-pass-1" })).status, 401, "the account is gone");
  // the username can be used again
  r = await json("/signup", { username: "leaver", password: "fresh-pass-22", agree: true });
  assert.equal(r.status, 200);
  // console deletion (password-checked)
  const c2 = r.headers.get("set-cookie").split(";")[0];
  r = await json("/owner/api/delete-account", { password: "wrong-wrong-1" }, { Cookie: c2, "X-Sonbal": "1" });
  assert.equal(r.status, 403);
  r = await json("/owner/api/delete-account", { password: "fresh-pass-22" }, { Cookie: c2, "X-Sonbal": "1" });
  assert.equal(r.status, 200);
  assert.equal((await fetch(`${BASE}/owner/api/state`, { headers: { Cookie: c2 } })).status, 401);
});

test("the paired phone can show the AI connection details", async () => {
  let r = await fetch(`${BASE}/api/device/agent`);
  assert.equal(r.status, 401);
  r = await fetch(`${BASE}/api/device/agent`, { headers: { Authorization: "Bearer " + agentToken } });
  assert.equal(r.status, 401, "the AI token is not a device token");
  const st = await owner("state");
  assert.match(st.body.agent.pickleBrief, /api\/v1\/guide/);
  assert.match(st.body.agent.rolePrompt, /phone_status/);
});

test("multiple phones on one account: per-phone tokens, names, routing, pause and unpair", async () => {
  const connectNamedPhone = (tok, appLabel, model) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${BASE.replace("http", "ws")}/device/ws`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      ws.on("unexpected-response", (_q, res) => reject(new Error(`ws rejected ${res.statusCode}`)));
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.t === "welcome") {
          ws.send(
            JSON.stringify({
              t: "hello",
              device: { model, manufacturer: "samsung", android: "13", sdk: 33, app: "0.2.0", screenshot: "accessibility" },
              paused: false,
              app: { pkg: "com.example." + model.toLowerCase(), label: appLabel },
              battery: 77,
              charging: true,
              screenOn: true,
            }),
          );
          resolve(ws);
          return;
        }
        if (msg.t === "cmd") {
          const reply = (r) => ws.send(JSON.stringify({ t: "res", id: msg.id, ...r }));
          if (msg.action === "screen") {
            return reply({ ok: true, data: screen({ app: { pkg: "com.example", label: appLabel } }) });
          }
          return reply({ ok: true, data: { message: `${appLabel}:${msg.action}`, screen: screen({ app: { pkg: "com.example", label: appLabel } }) } });
        }
      });
    });

  // Pair phone 1 with a preset name "거실폰"
  let p1 = await owner("pair", { name: "거실폰" });
  const c1 = p1.body.url.split("/p/")[1];
  const j1 = await (
    await fetch(`${BASE}/api/device/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: c1, device: { model: "S21", manufacturer: "samsung", android: "13" } }),
    })
  ).json();
  assert.equal(j1.deviceName, "거실폰");

  // Pair phone 2 with a default name, then rename it to "안방폰"
  let p2 = await owner("pair", {});
  const c2 = p2.body.url.split("/p/")[1];
  const j2 = await (
    await fetch(`${BASE}/api/device/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: c2, device: { model: "Pixel7", manufacturer: "Google", android: "14" } }),
    })
  ).json();
  const ren = await owner(`devices/${j2.deviceId}/rename`, { name: "안방폰" });
  assert.equal(ren.status, 200);
  assert.equal(ren.body.name, "안방폰");

  // Connect both phones simultaneously
  const ws1 = await connectNamedPhone(j1.token, "쿠팡", "S21");
  const ws2 = await connectNamedPhone(j2.token, "배민", "Pixel7");
  await new Promise((r) => setTimeout(r, 250));

  try {
    const st = await owner("state");
    assert.equal(st.body.devices.length, 2);
    const d1 = st.body.devices.find((d) => d.id === j1.deviceId);
    const d2 = st.body.devices.find((d) => d.id === j2.deviceId);
    assert.equal(d1.online, true);
    assert.equal(d2.online, true);
    assert.notEqual(d1.agent.token, d2.agent.token, "each phone gets its own AI token");
    assert.notEqual(d1.agent.token, st.body.agent.token, "phone token differs from account-wide token");
    assert.match(d1.agent.rolePrompt, /거실폰/);
    assert.match(d2.agent.rolePrompt, /안방폰/);

    // Per-phone /api/device/agent returns that specific phone's token & name
    const ai2 = await (await fetch(`${BASE}/api/device/agent`, { headers: { Authorization: "Bearer " + j2.token } })).json();
    assert.equal(ai2.token, d2.agent.token);
    assert.equal(ai2.deviceName, "안방폰");

    // Device-scoped token for 거실폰 automatically targets 거실폰 and refuses 안방폰
    let r = await legacyRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false } }, { token: d1.agent.token });
    assert.match(r.body.result.content[0].text, /Phone: 거실폰/);
    assert.match(r.body.result.content[0].text, /App: 쿠팡/);

    r = await legacyRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false, phone: "안방폰" } }, { token: d1.agent.token });
    assert.equal(r.body.result.isError, true);
    assert.match(r.body.result.content[0].text, /PHONE NOT FOUND/);

    // Device-scoped token for 안방폰 automatically targets 안방폰
    r = await legacyRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false } }, { token: d2.agent.token });
    assert.match(r.body.result.content[0].text, /Phone: 안방폰/);
    assert.match(r.body.result.content[0].text, /App: 배민/);

    // Account-wide token sees both phones via phone_list and targets by name
    r = await modernRpc("tools/call", { name: "phone_list", arguments: {} });
    assert.match(r.body.result.content[0].text, /거실폰/);
    assert.match(r.body.result.content[0].text, /안방폰/);

    // Account-wide token without phone arg asks to disambiguate when 2 phones are online
    r = await modernRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false } });
    assert.equal(r.body.result.isError, true);
    assert.match(r.body.result.content[0].text, /PHONE SELECTION REQUIRED/);

    // Account-wide token WITH phone="안방폰" targets 안방폰
    r = await modernRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false, phone: "안방폰" } });
    assert.equal(r.body.result.isError, undefined);
    assert.match(r.body.result.content[0].text, /Phone: 안방폰/);
    assert.match(r.body.result.content[0].text, /App: 배민/);

    // Per-phone pause pauses ONLY 거실폰 while 안방폰 still works
    await owner("pause", { paused: true, deviceId: j1.deviceId });
    r = await legacyRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false } }, { token: d1.agent.token });
    assert.equal(r.body.result.isError, true);
    assert.match(r.body.result.content[0].text, /PAUSED BY OWNER/);
    r = await legacyRpc("tools/call", { name: "phone_screen", arguments: { screenshot: false } }, { token: d2.agent.token });
    assert.equal(r.body.result.isError, undefined);
    await owner("pause", { paused: false, deviceId: j1.deviceId });

    // Rotating 거실폰's token revokes only 거실폰's old token
    const rot = await owner(`devices/${j1.deviceId}/agent-token`, {});
    assert.equal(rot.status, 200);
    r = await legacyRpc("tools/list", {}, { path: `/mcp/${d1.agent.token}` });
    assert.equal(r.status, 401);
    r = await legacyRpc("tools/list", {}, { path: `/mcp/${rot.body.token}` });
    assert.equal(r.status, 200);
    r = await legacyRpc("tools/list", {}, { path: `/mcp/${d2.agent.token}` });
    assert.equal(r.status, 200);

    // Unpairing 안방폰 closes only 안방폰 while 거실폰 stays online
    const ws2Closed = new Promise((resolve) => ws2.on("close", (code) => resolve(code)));
    await owner("unpair", { deviceId: j2.deviceId });
    assert.equal(await ws2Closed, 4001);
    const stAfter = await owner("state");
    assert.equal(stAfter.body.devices.length, 1);
    assert.equal(stAfter.body.devices[0].name, "거실폰");
    assert.equal(stAfter.body.devices[0].online, true);
  } finally {
    try { ws1.close(); } catch {}
    try { ws2.close(); } catch {}
  }
});
