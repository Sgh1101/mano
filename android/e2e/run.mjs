// End-to-end test on a real Android emulator:
//   relay server (wrangler dev) <-> Sonbal app (accessibility service) <-> fake shop app
// The test plays both the AI (MCP tool calls) and the owner (console API).
//
//   node android/e2e/run.mjs        # needs adb with one emulator, and the debug APKs built
//
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = 8787;
const BASE = `http://127.0.0.1:${PORT}`;
const FROM_EMULATOR = `http://10.0.2.2:${PORT}`;
const PASSWORD = "e2e-password-123";
const APP = "io.github.sgh1101.mano";
// Classes keep the original namespace; only the application id changed.
const CLS = "io.github.sgh1101.sonbal";
const SHOP = "io.github.sgh1101.sonbal.fixture";
const OUT = process.env.E2E_OUT || join(ROOT, "android", "e2e", "out");
// CI installs the minified release build; locally the debug build is fine.
const APK = process.env.SONBAL_APK || join(ROOT, "android/app/build/outputs/apk/debug/app-debug.apk");
mkdirSync(OUT, { recursive: true });

let cookie = "";
let mcpPath = "";
let rpcId = 1;
let wrangler;

// ------------------------------------------------------------------ helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);

const execFileP = promisify(execFile);

/** Async on purpose: a blocked event loop lets fetch reuse keep-alive sockets the server already closed. */
async function adb(...args) {
  const { stdout } = await execFileP("adb", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}

/** A screenshot of the device, saved to out/ and printed as base64 (CI artifacts are not always reachable). */
async function deviceShot(name) {
  const { stdout } = await execFileP("adb", ["exec-out", "screencap", "-p"], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
  writeFileSync(join(OUT, `${name}.png`), stdout);
  console.log(`SHOT ${name} ${stdout.toString("base64")}`);
}

/** fetch, retried once when a reused keep-alive socket turns out to be closed. */
async function http(url, opts) {
  try {
    return await fetch(url, opts);
  } catch (e) {
    const code = e?.cause?.code;
    if (code !== "UND_ERR_SOCKET" && code !== "ECONNRESET") throw e;
    log(`retrying ${new URL(url).pathname.slice(0, 40)} after ${code}`);
    await sleep(300);
    return fetch(url, opts);
  }
}

async function until(what, fn, ms = 60_000, every = 1_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

async function owner(path, body) {
  const opts = { headers: { Cookie: cookie } };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.headers["X-Sonbal"] = "1";
    opts.body = JSON.stringify(body);
  }
  const res = await http(`${BASE}/owner/api/${path}`, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`owner ${path} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

/** Calls an MCP tool like an AI client would; returns { text, images, isError }. */
async function tool(name, args = {}) {
  const res = await http(`${BASE}${mcpPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${name}: ${JSON.stringify(body.error)}`);
  const content = body.result.content ?? [];
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const images = content.filter((c) => c.type === "image");
  log(`${name} ${JSON.stringify(args)} ->\n${text.split("\n").slice(0, 14).join("\n")}${images.length ? `\n(+${images.length} image)` : ""}`);
  return { text, images, isError: body.result.isError === true };
}

function elementIndex(text, pattern) {
  for (const line of text.split("\n")) {
    const m = /^\[(\d+)\] (.*)$/.exec(line);
    if (m && pattern.test(m[2])) return Number(m[1]);
  }
  throw new Error(`no element matching ${pattern} in:\n${text}`);
}

/** Runs a device shell command for diagnostics; never throws. */
async function sh(cmd) {
  try {
    return await adb("shell", cmd);
  } catch (e) {
    return `(${cmd}: ${String(e.message).split("\n")[0]})`;
  }
}

/** Fresh uiautomator dump (a failed dump throws instead of returning an old file). */
async function uiDump() {
  return adb("shell", "rm -f /sdcard/sonbal-ui.xml; uiautomator dump /sdcard/sonbal-ui.xml >/dev/null 2>&1; cat /sdcard/sonbal-ui.xml");
}

/** uiautomator XML -> [{ text, "resource-id", package, bounds, ... }] */
function nodes(xml) {
  return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])));
}

async function tapNode(xml, pred) {
  const n = nodes(xml).find(pred);
  if (!n?.bounds) return false;
  const [x1, y1, x2, y2] = n.bounds.match(/\d+/g).map(Number);
  await adb("shell", "input", "tap", String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2)));
  return true;
}

function describeScreen(xml) {
  return nodes(xml)
    .filter((n) => n.text || n["content-desc"])
    .slice(0, 60)
    .map((n) => `  ${n.package} ${String(n.class).split(".").pop()} "${n.text || n["content-desc"]}" ${n["resource-id"] || ""} ${n.bounds}`)
    .join("\n");
}

/** "System UI isn't responding" dialogs are common right after an emulator boots: press Wait. */
async function dismissAnr(xml) {
  return tapNode(xml, (n) => n["resource-id"] === "android:id/aerr_wait");
}

/** Prints what the phone is doing into the CI log (artifacts are not always reachable). Returns the UI dump. */
async function diagnostics() {
  console.log(`---- focus\n${await sh("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' || true")}`);
  console.log(`---- crash buffer\n${await sh("logcat -d -b crash | tail -n 80")}`);
  console.log(`---- activity starts\n${await sh("logcat -d -v brief ActivityTaskManager:I '*:S' | grep -E 'START|Displayed' | tail -n 20")}`);
  console.log(`---- app log\n${await sh(`logcat -d -v brief Sonbal:V AndroidRuntime:E '*:S' | tail -n 80`)}`);
  console.log(`---- app process log\n${await sh(`pid=$(pidof ${APP}); [ -n "$pid" ] && logcat -d -v brief --pid=$pid | tail -n 80 || echo '(not running)'`)}`);
  try {
    const xml = await uiDump();
    console.log(`---- screen\n${describeScreen(xml)}`);
    return xml;
  } catch (e) {
    console.log(`---- screen: ${e.message}`);
    return "";
  }
}

// ------------------------------------------------------------------ steps

async function startServer() {
  const persist = mkdtempSync(join(tmpdir(), "sonbal-e2e-"));
  wrangler = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persist, "--log-level", "warn", "--show-interactive-dev-session=false"],
    { cwd: join(ROOT, "server"), stdio: ["ignore", "inherit", "inherit"], detached: true },
  );
  await until("relay server", async () => (await fetch(`${BASE}/api/info`)).ok, 120_000);
  log("relay server is up");
}

async function login() {
  // Each owner has an account; the test signs one up (that also logs in).
  const r = await fetch(`${BASE}/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `username=e2e_owner&password=${encodeURIComponent(PASSWORD)}&agree=1`,
    redirect: "manual",
  });
  assert.equal(r.status, 303, "sign-up");
  cookie = r.headers.get("set-cookie").split(";")[0];
  const s = await owner("state");
  mcpPath = new URL(s.agent.mcpUrl).pathname;
}

async function preparePhone() {
  await adb("wait-for-device");
  await adb("shell", "svc power stayon true");
  await adb("shell", "wm dismiss-keyguard");
  await adb("shell", "settings put global window_animation_scale 0");
  await adb("shell", "settings put global transition_animation_scale 0");
  await adb("shell", "settings put global animator_duration_scale 0");
  // A system app that stops responding is restarted instead of covering the screen with a dialog.
  // (If Sonbal itself stopped responding it would be killed too, and the test would still fail.)
  await adb("shell", "settings put global hide_error_dialogs 1");
  await adb("install", "-r", "-g", APK);
  await adb("install", "-r", join(ROOT, "android/fixture/build/outputs/apk/debug/fixture-debug.apk"));
  log(`APKs installed (${APK.split("/").pop()})`);
  // A freshly booted emulator is at its busiest; start once the home screen answers.
  await until("home screen", async () => {
    const xml = await uiDump();
    if (await dismissAnr(xml)) return false;
    return nodes(xml).some((n) => /launcher/i.test(n.package ?? ""));
  }, 90_000, 2_000).then(() => log("home screen is up"), (e) => log(`continuing anyway: ${e.message}`));
}

async function pair() {
  const { url } = await owner("pair", {});
  const code = new URL(url).pathname.replace("/p/", "");
  const link = `sonbal://pair?s=${encodeURIComponent(FROM_EMULATOR)}&c=${code}`;
  // Pair before the accessibility service is on: uiautomator would suspend it while dumping.
  log(`am start ->\n${await adb("shell", `am start -W -a android.intent.action.VIEW -d '${link}' ${APP}`)}`);
  // Tap the dialog's "연결" until the server sees the phone: on a busy emulator a tap that lands
  // while the dialog is still coming up goes to the screen behind it.
  let screen = "";
  let taps = 0;
  try {
    await until("pairing on the server", async () => {
      if ((await owner("state")).device) return true;
      screen = await uiDump();
      if (await dismissAnr(screen)) return false;
      // The dialog's positive button ("연결"), not the main screen's own "연결" button.
      if (await tapNode(screen, (n) => n.package === APP && n["resource-id"] === "android:id/button1" && n.text === "연결")) taps++;
      return false;
    }, 90_000, 3_000);
  } catch (e) {
    console.log(`screen while pairing (${taps} taps):\n${describeScreen(screen)}`);
    throw e;
  }
  log(`phone paired (${taps} tap${taps === 1 ? "" : "s"} on the dialog)`);
  // After pairing the app shows the accessibility disclosure (Google Play's prominent-disclosure rule);
  // the service stays idle until the owner taps "동의".
  let consentTaps = 0;
  await until("accessibility consent", async () => {
    const sc = await uiDump();
    if (await dismissAnr(sc)) return false;
    if (await tapNode(sc, (n) => n.package === APP && n["resource-id"] === "android:id/button1" && n.text === "동의")) {
      consentTaps++;
      return false;
    }
    return consentTaps > 0;
  }, 60_000, 2_000);
  log("accessibility disclosure accepted");
  await adb("shell", "settings", "put", "secure", "enabled_accessibility_services", `${APP}/${CLS}.agent.AgentService`);
  await adb("shell", "settings", "put", "secure", "accessibility_enabled", "1");
  await until("phone online", async () => (await owner("state")).device?.online, 60_000);
  log("phone online");
}

async function scenario() {
  // Status and app launch.
  let r = await tool("phone_status");
  assert.match(r.text, /phone: \{/);

  r = await tool("phone_open", { app: "마노 테스트 가게" });
  assert.ok(!r.isError, "open shop");
  assert.match(r.text, /Opened 마노 테스트 가게/);

  // Look at the screen, with a screenshot.
  r = await tool("phone_screen", {});
  assert.equal(r.images.length, 1, "screenshot attached");
  writeFileSync(join(OUT, "shop.jpg"), Buffer.from(r.images[0].data, "base64"));
  assert.match(r.text, /App: 마노 테스트 가게/);

  // An ordinary button just works.
  let i = elementIndex(r.text, /^button "장바구니 담기"/);
  r = await tool("phone_tap", { element: i });
  assert.ok(!r.isError, "cart tap");
  assert.match(r.text, /마지막으로 누른 버튼: 장바구니 담기/);

  // The payment button stops and asks the owner.
  i = elementIndex(r.text, /^button "12,900원 결제하기"/);
  r = await tool("phone_tap", { element: i });
  assert.match(r.text, /APPROVAL REQUIRED/);
  const id = /request_id: ([a-z0-9]+)/.exec(r.text)[1];
  let state = await owner("state");
  const req = state.requests.find((q) => q.id === id);
  assert.equal(req?.status, "pending", "approval is pending");
  assert.equal(req.category, "payment");
  assert.ok(req.hasShot, "owner gets a screenshot");
  const shot = await fetch(`${BASE}/owner/api/requests/${id}/shot`, { headers: { Cookie: cookie } });
  writeFileSync(join(OUT, "approval.jpg"), Buffer.from(await shot.arrayBuffer()));

  // Nothing happened yet.
  r = await tool("phone_screen", { screenshot: false });
  assert.match(r.text, /마지막으로 누른 버튼: 장바구니 담기/);

  // Owner approves on their phone; the spare phone taps it.
  await owner(`requests/${id}`, { decision: "approve" });
  r = await tool("wait_for_owner", { request_id: id, timeout_seconds: 20 });
  assert.match(r.text, /status: done/);
  r = await tool("phone_screen", { screenshot: false });
  assert.match(r.text, /마지막으로 누른 버튼: 12,900원 결제하기/);

  // Denied requests do nothing.
  i = elementIndex(r.text, /^button "12,900원 결제하기"/);
  r = await tool("phone_tap", { element: i });
  const denyId = /request_id: ([a-z0-9]+)/.exec(r.text)[1];
  await owner(`requests/${denyId}`, { decision: "deny" });
  r = await tool("wait_for_owner", { request_id: denyId, timeout_seconds: 5 });
  assert.match(r.text, /status: denied/);

  // An approval covers the screen the owner saw: if the AI acts in between, it is cancelled.
  r = await tool("phone_screen", { screenshot: false });
  i = elementIndex(r.text, /^button "12,900원 결제하기"/);
  r = await tool("phone_tap", { element: i });
  const staleId = /request_id: ([a-z0-9]+)/.exec(r.text)[1];
  r = await tool("phone_screen", { screenshot: false });
  i = elementIndex(r.text, /^button "장바구니 담기"/);
  r = await tool("phone_tap", { element: i });
  assert.ok(!r.isError, "cart tap while an approval waits");
  await owner(`requests/${staleId}`, { decision: "approve" });
  r = await tool("wait_for_owner", { request_id: staleId, timeout_seconds: 20 });
  assert.match(r.text, /status: failed/);
  r = await tool("phone_screen", { screenshot: false });
  assert.match(r.text, /마지막으로 누른 버튼: 장바구니 담기/);

  // Typing into a normal field.
  r = await tool("phone_screen", { screenshot: false });
  i = elementIndex(r.text, /^input .*hint="검색어 입력"/);
  r = await tool("phone_type", { element: i, text: "물티슈" });
  assert.ok(!r.isError, "type search");
  assert.match(r.text, /input "물티슈"/);

  // Password fields are off-limits.
  i = elementIndex(r.text, /password/);
  r = await tool("phone_type", { element: i, text: "hunter2" });
  assert.match(r.text, /BLOCKED/);

  // Phone calls via links are blocked.
  r = await tool("phone_open", { url: "tel:01012345678" });
  assert.match(r.text, /BLOCKED/);

  // Owner pause from the console stops the AI.
  await owner("pause", { paused: true });
  r = await tool("phone_tap", { x: 10, y: 10 });
  assert.match(r.text, /PAUSED/);
  await owner("pause", { paused: false });

  // Scroll and keys.
  r = await tool("phone_scroll", { direction: "down" });
  assert.ok(!r.isError, "scroll");
  r = await tool("phone_key", { key: "home" });
  assert.ok(!r.isError, "home");
  assert.doesNotMatch(r.text, /App: 마노 테스트 가게/, "the result shows the home screen, not the app we left");
  log(`home screen readable: ${!/no readable elements/i.test(r.text)}`);

  // The AI may not operate Sonbal itself, e.g. flip its own "AI 조작 허용" switch.
  await adb("shell", `am start -W -n ${APP}/${CLS}.ui.MainActivity`);
  r = await tool("phone_screen", { screenshot: false });
  assert.match(r.text, /App: .*\(io\.github\.sgh1101\.mano\)/);
  i = elementIndex(r.text, /^switch /);
  r = await tool("phone_tap", { element: i });
  assert.match(r.text, /BLOCKED/);
  r = await tool("phone_status");
  assert.match(r.text, /"paused":false/);
  // Asking for it by package never opens Sonbal (the app list leaves it out) nor a look-alike package.
  r = await tool("phone_open", { app: APP });
  assert.match(r.text, /No installed app matches/);

  // Pictures of Sonbal's own screen, light and dark, for checking the design.
  try {
    await adb("shell", `am start -W -n ${APP}/${CLS}.ui.MainActivity`);
    await sleep(800);
    await deviceShot("app-light-top");
    await sh("input swipe 384 1000 384 250 400");
    await sleep(800);
    await deviceShot("app-light-more");
    await sh("cmd uimode night yes");
    await sleep(1500);
    await adb("shell", `am start -W -n ${APP}/${CLS}.ui.MainActivity`);
    await sleep(800);
    await deviceShot("app-dark-top");
    await sh("cmd uimode night no");
  } catch (e) {
    log(`app screenshots skipped: ${e.message}`);
  }

  await lockScreenCheck();

  state = await owner("state");
  log(`activity log:\n${state.logs.slice(0, 15).map((l) => `  ${l.origin} ${l.summary}`).join("\n")}`);
  // Debug builds log connection changes and how long each screen read took.
  log(`app log:\n${await sh("logcat -d -v time Sonbal:V '*:S' | tail -n 60")}`);
}

// PIN lock screen: the published app refuses it; the owner build (MANO_OWNER_UNLOCK=1) types the saved PIN.
async function lockScreenCheck() {
  const OWNER = process.env.E2E_OWNER_UNLOCK === "1";
  const control = (action, args = {}) => owner("control", { action, args });
  const elsOf = (r) => r?.data?.screen?.els || r?.data?.els || [];
  if (OWNER) {
    await adb("shell", `am start -W -n ${APP}/${CLS}.ui.MainActivity`);
    await sleep(800);
    // The PIN input is a password field (its hint is not read out), so find it just above "PIN 저장".
    let els = [];
    let save;
    for (let i = 0; i < 10 && !save; i++) {
      els = elsOf(await control("screen", { screenshot: false }));
      save = els.find((e) => e.t === "PIN 저장");
      if (!save) await control("scroll", { direction: "down" });
    }
    const field = save && els.filter((e) => e.k === "in" && e.y < save.y).sort((a, b) => b.y - a.y)[0];
    if (!field) log(`owner card not found; screen:\n${els.map((e) => `  [${e.i}] ${e.k} "${e.t || ""}" h="${e.h || ""}" y=${e.y}`).join("\n")}`);
    assert.ok(field, "the owner build shows the unlock card");
    await control("type", { element: field.i, text: "1234" });
    const save2 = elsOf(await control("screen", { screenshot: false })).find((e) => e.t === "PIN 저장");
    assert.ok(save2, "save button");
    await control("tap", { element: save2.i });
    await sleep(600);
    els = elsOf(await control("screen", { screenshot: false }));
    const label = els.find((e) => /잠금 해제 허용/.test(e.t || ""));
    const sw = label && els.filter((e) => e.k === "sw").sort((a, b) => Math.abs(a.y - label.y) - Math.abs(b.y - label.y))[0];
    assert.ok(sw, "unlock switch");
    await control("tap", { element: sw.i });
    await sleep(600);
    const agree = elsOf(await control("screen", { screenshot: false })).find((e) => /이해했어요, 켜기/.test(e.t || ""));
    assert.ok(agree, "turning it on shows the warning first");
    await control("tap", { element: agree.i });
    await sleep(400);
    await adb("shell", "input", "keyevent", "KEYCODE_HOME");
  }
  await adb("shell", "locksettings", "set-pin", "1234");
  await adb("shell", "input", "keyevent", "KEYCODE_SLEEP");
  await sleep(1500);
  const r = await tool("phone_screen", { screenshot: false });
  try {
    if (OWNER) {
      assert.doesNotMatch(r.text, /LOCKED/, "the owner build unlocks with the saved PIN");
      log("owner build: unlocked the PIN lock screen by itself");
    } else {
      assert.match(r.text, /LOCKED/, "the published build never unlocks a PIN lock");
      log("published build: refused the PIN lock screen");
    }
  } finally {
    await adb("shell", "locksettings", "clear", "--old", "1234").catch(() => {});
    await adb("shell", "input", "keyevent", "KEYCODE_WAKEUP").catch(() => {});
    await adb("shell", "wm", "dismiss-keyguard").catch(() => {});
    await sleep(800);
  }
}

async function crashes() {
  const out = await adb("logcat", "-d", "-b", "crash");
  return out.split("\n").filter((l) => l.includes(APP)).join("\n");
}

// ------------------------------------------------------------------ main

let failed = false;
try {
  await startServer();
  await login();
  await preparePhone();
  await pair();
  await scenario();
  const c = await crashes();
  assert.equal(c, "", `app crashed:\n${c}`);
  log("✅ all end-to-end checks passed");
} catch (e) {
  failed = true;
  console.error("❌ e2e failed:", e);
  const xml = await diagnostics();
  try {
    writeFileSync(join(OUT, "ui.xml"), xml);
    writeFileSync(join(OUT, "logcat.txt"), await adb("logcat", "-d", "-t", "3000"));
    execFileSync("sh", ["-c", `adb exec-out screencap -p > '${join(OUT, "screen.png")}'`]);
  } catch (err) {
    console.error("could not collect diagnostics:", err.message);
  }
} finally {
  if (wrangler) {
    try {
      process.kill(-wrangler.pid, "SIGTERM");
    } catch {}
  }
}
process.exit(failed ? 1 : 0);
