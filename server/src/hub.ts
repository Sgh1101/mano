// The single Durable Object behind a Sonbal deployment.
//
// It keeps the phone's WebSocket (hibernation API, so an idle phone costs nothing),
// relays commands from the AI (MCP / REST) and from the owner's console, stores
// approval requests, and pushes notifications to the owner's own phone.

import { DurableObject } from "cloudflare:workers";
import { renderSVG } from "uqr";
import type { Env } from "./env";
import { handleMcpHttp, type McpHost } from "./mcp";
import {
  runTool,
  TOOLS,
  type OwnerRequestView,
  type PhoneResult,
  type PhoneSummary,
  type ScreenData,
  type ToolBackend,
  type ToolOutput,
} from "./tools";
import {
  generateVapidKeys,
  sendWebPush,
  validSubscription,
  type PushSubscriptionJSON,
  type VapidKeys,
} from "./webpush";
import * as u from "./util";
import { agentGuide, pickleBrief, rolePrompt } from "./guide";

type Origin = "agent" | "owner";
type Json = Record<string, unknown>;
type AgentAuth = { scope: "account" } | { scope: "device"; deviceId: string };

interface DeviceRecord {
  id: string;
  name: string;
  tokenHash: string;
  agentToken: string;
  pairedAt: number;
  lastSeen: number;
  paused?: boolean;
  info: Json;
  state?: PhoneState;
}

interface PhoneState {
  paused: boolean;
  app?: { pkg?: string; label?: string };
  battery?: number;
  charging?: boolean;
  screenOn?: boolean;
  updated: number;
}

interface StoredSub extends PushSubscriptionJSON {
  created: number;
  ua: string;
}

interface RequestRow extends Record<string, SqlStorageValue> {
  id: string;
  kind: string;
  status: string;
  created: number;
  expires: number;
  category: string | null;
  title: string;
  detail: string | null;
  app: string | null;
  options: string | null;
  answer: string | null;
  result: string | null;
  shot: string | null;
  decided: number | null;
  device_id: string | null;
  device_name: string | null;
}

const SESSION_COOKIE = "__Host-sonbal";
const SESSION_IDLE_MS = 60 * 24 * 3600 * 1000;
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_LINK_TTL_MS = 5 * 60 * 1000;
const APPROVAL_TTL_MS = 5 * 60 * 1000;
const QUESTION_TTL_MS = 30 * 60 * 1000;
const MAX_DEVICES = 10;
const PING = '{"t":"ping"}';
const PONG = '{"t":"pong"}';
const OWNER_ACTIONS = new Set(["screen", "tap", "type", "key", "scroll", "swipe", "open", "wait", "status"]);

const CATEGORY_KO: Record<string, string> = {
  payment: "결제",
  identity: "본인인증",
  sensitive_app: "금융·인증 앱",
  destructive: "탈퇴·해지",
  custom: "내 규칙",
};

export class Hub extends DurableObject<Env> {
  private sql: SqlStorage;
  /** Screenshots handed to REST callers as links (newest last, kept in memory only). */
  private recentShots = new Map<string, Uint8Array>();
  private pending = new Map<string, { deviceId: string; resolve: (r: PhoneResult) => void }>();
  private waiters = new Map<string, Set<() => void>>();
  /** This account's id (set by the router on every request); every secret handed out starts with it. */
  private acct = "";
  /** Last time noteAgentSeen() wrote, to keep writes rare. */
  private agentSeenAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    // Keep-alive pings from the phone are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private addColumnIfMissing(table: string, col: string, type: string): void {
    const cols = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
    if (!cols.some((c) => c.name === col)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
  }

  private migrate(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS sessions (h TEXT PRIMARY KEY, created INTEGER NOT NULL, last INTEGER NOT NULL, ua TEXT)",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS codes (h TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL, meta TEXT)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS login_fails (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, since INTEGER NOT NULL)",
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
      category TEXT, title TEXT NOT NULL, detail TEXT, app TEXT, options TEXT, answer TEXT, result TEXT, shot TEXT, decided INTEGER,
      device_id TEXT, device_name TEXT)`);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, origin TEXT NOT NULL, action TEXT NOT NULL, ok INTEGER NOT NULL, summary TEXT, device_id TEXT, device_name TEXT)",
    );
    this.addColumnIfMissing("codes", "meta", "TEXT");
    this.addColumnIfMissing("requests", "device_id", "TEXT");
    this.addColumnIfMissing("requests", "device_name", "TEXT");
    this.addColumnIfMissing("logs", "device_id", "TEXT");
    this.addColumnIfMissing("logs", "device_name", "TEXT");
  }

  // ------------------------------------------------------------------ kv & device store helpers

  private kvGet<T>(k: string): T | undefined {
    const rows = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", k).toArray();
    return rows.length ? (JSON.parse(rows[0].v) as T) : undefined;
  }

  private kvSet(k: string, v: unknown): void {
    this.sql.exec(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      k,
      JSON.stringify(v),
    );
  }

  private kvDel(k: string): void {
    this.sql.exec("DELETE FROM kv WHERE k = ?", k);
  }

  private uniqueDeviceName(base: string, existing: DeviceRecord[], skipId?: string): string {
    const clean = u.clip(base.trim(), 36) || "공기계";
    const taken = new Set(existing.filter((d) => d.id !== skipId).map((d) => d.name.trim().toLowerCase()));
    if (!taken.has(clean.toLowerCase())) return clean;
    for (let n = 2; n < 100; n++) {
      const candidate = `${clean} ${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${clean} ${u.shortId().slice(0, 4)}`;
  }

  private defaultDeviceName(info: Json, existing: DeviceRecord[], requestedName?: string): string {
    if (requestedName && requestedName.trim()) return this.uniqueDeviceName(requestedName, existing);
    const label = [info.manufacturer, info.model].filter((v) => typeof v === "string" && v.trim()).join(" ").trim();
    return this.uniqueDeviceName(label || "공기계", existing);
  }

  private loadDevices(): DeviceRecord[] {
    let list = this.kvGet<DeviceRecord[]>("devices");
    if (!list) {
      const legacy = this.kvGet<Partial<DeviceRecord>>("device");
      if (legacy && legacy.id && legacy.tokenHash) {
        const legacyState = this.kvGet<PhoneState>("phoneState");
        const info = (legacy.info && typeof legacy.info === "object" ? legacy.info : {}) as Json;
        list = [
          {
            id: legacy.id,
            name: this.defaultDeviceName(info, []),
            tokenHash: legacy.tokenHash,
            agentToken: this.acct ? this.secret(32) : u.randomToken(32),
            pairedAt: legacy.pairedAt ?? Date.now(),
            lastSeen: legacy.lastSeen ?? 0,
            paused: false,
            info,
            state: legacyState,
          },
        ];
        this.kvSet("devices", list);
        this.kvDel("device");
        this.kvDel("phoneState");
      } else {
        list = [];
      }
    }
    let dirty = false;
    for (const d of list) {
      if (!d.name) {
        d.name = this.defaultDeviceName(d.info ?? {}, list, undefined);
        dirty = true;
      }
      if (!d.agentToken && this.acct) {
        d.agentToken = this.secret(32);
        dirty = true;
      }
    }
    if (dirty) this.kvSet("devices", list);
    return list;
  }

  private saveDevices(list: DeviceRecord[]): void {
    this.kvSet("devices", list);
  }

  private primaryDevice(devices = this.loadDevices()): DeviceRecord | null {
    if (!devices.length) return null;
    return devices.find((d) => !!this.deviceWs(d.id)) ?? devices[0];
  }

  private isDevicePaused(dev: DeviceRecord): boolean {
    return this.ownerPaused() || dev.paused === true;
  }

  // ------------------------------------------------------------------ routing

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const acct = req.headers.get("X-Mano-Acct");
    if (u.isAcct(acct)) this.acct = acct;
    try {
      if (p === "/device/ws") return await this.deviceSocket(req);
      if (p === "/api/device/pair") return await this.pairDevice(req);
      if (p === "/api/device/agent") return await this.deviceAgentInfo(req, url);
      if (p === "/api/info") {
        return u.json({ name: "sonbal", version: u.SERVER_VERSION, configured: this.configured(), apkUrl: `${url.origin}/mano.apk` });
      }
      if (p === "/login") return await this.login(req, false);
      if (p === "/signup") return await this.login(req, true);
      if (p === "/account/delete") return await this.deleteByPassword(req);
      if (p === "/logout") return await this.logout(req);
      if (p.startsWith("/login/link/")) return await this.loginLink(req, p.slice("/login/link/".length));
      if (p === "/mcp" || p.startsWith("/mcp/")) return await this.mcp(req, p);
      if (p.startsWith("/api/v1/")) return await this.rest(req, p);
      if (p === "/openapi.json") return this.openapi(url);
      if (p.startsWith("/owner/api/")) return await this.ownerApi(req, url);
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("hub error", p, err);
      return u.json({ error: "internal_error" }, { status: 500 });
    }
  }

  private configured(): boolean {
    return !!this.kvGet<u.PasswordRecord>("password");
  }

  /** Account deletion: unpair the phone, then erase every row this account has (no backups are kept). */
  private async deleteEverything(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify({ t: "bye", reason: "account_deleted" }));
        ws.close(4001, "account deleted");
      } catch {
        /* ignore */
      }
    }
    this.recentShots.clear();
    await this.ctx.storage.deleteAll();
    this.migrate();
  }

  /** The public deletion page posts username + password here (via the router). */
  private async deleteByPassword(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const form = req.headers.get("X-Mano-Form") === "1";
    const done = (q: string, status: number) =>
      form ? new Response(null, { status: 303, headers: { Location: `/account/delete?${q}` } }) : u.json({ result: q }, { status });
    const ip = this.clientIp(req);
    if (this.loginBlocked(ip)) return done("error=too_many_attempts", 429);
    const b = (await req.json().catch(() => ({}))) as Json;
    const rec = this.kvGet<u.PasswordRecord>("password");
    const ok = await u.checkPassword(typeof b.password === "string" ? b.password : "", rec ?? (await u.hashPassword("no-such-account")));
    if (!rec || !ok) {
      this.recordLoginFail(ip);
      return done("error=wrong_password", 401);
    }
    await this.deleteEverything();
    return done("done=1", 200);
  }

  /** A new secret for this account: the account id, then random characters. */
  private secret(bytes: number): string {
    return this.acct + u.randomToken(bytes);
  }

  private rememberOrigin(req: Request): void {
    const origin = new URL(req.url).origin;
    if (this.kvGet<string>("origin") !== origin) this.kvSet("origin", origin);
  }

  private isAllowedOrigin(origin: string, self: string): boolean {
    if (origin === self) return true;
    const allowed = (this.env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return allowed.includes("*") || allowed.includes(origin);
  }

  // ------------------------------------------------------------------ phone connection

  private deviceWs(deviceId?: string | null): WebSocket | null {
    const sockets = deviceId ? this.ctx.getWebSockets("dev:" + deviceId) : this.ctx.getWebSockets("device");
    for (const ws of sockets) {
      if (ws.readyState === 1) return ws;
    }
    return null;
  }

  private wsDeviceId(ws: WebSocket): string | null {
    try {
      const att = ws.deserializeAttachment() as { deviceId?: string } | null;
      return typeof att?.deviceId === "string" ? att.deviceId : null;
    } catch {
      return null;
    }
  }

  private async authenticateDeviceToken(token: string | null): Promise<DeviceRecord | null> {
    if (!token) return null;
    const h = await u.hashToken(token);
    for (const dev of this.loadDevices()) {
      if (await u.safeEqual(h, dev.tokenHash)) return dev;
    }
    return null;
  }

  private async deviceSocket(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const token = u.bearerToken(req) ?? new URL(req.url).searchParams.get("token");
    const dev = await this.authenticateDeviceToken(token);
    if (!dev) {
      return new Response("unauthorized", { status: 401 });
    }
    for (const old of this.ctx.getWebSockets("dev:" + dev.id)) {
      try {
        old.close(4002, "replaced by a newer connection");
      } catch {
        /* already closed */
      }
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, ["device", "dev:" + dev.id]);
    server.serializeAttachment({ deviceId: dev.id, since: Date.now() });
    const devices = this.loadDevices();
    const rec = devices.find((d) => d.id === dev.id);
    if (rec) {
      rec.lastSeen = Date.now();
      this.saveDevices(devices);
    }
    server.send(
      JSON.stringify({
        t: "welcome",
        paused: this.isDevicePaused(dev),
        deviceId: dev.id,
        deviceName: dev.name,
        version: u.SERVER_VERSION,
      }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let msg: Json;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const deviceId = this.wsDeviceId(ws);
    switch (msg.t) {
      case "ping":
        ws.send(PONG);
        break;
      case "hello":
        if (deviceId) this.onHello(deviceId, msg);
        break;
      case "res": {
        const id = typeof msg.id === "string" ? msg.id : "";
        const entry = this.pending.get(id);
        if (entry && (!deviceId || entry.deviceId === deviceId)) {
          entry.resolve(this.sanitizeResult(msg));
        }
        break;
      }
      case "approval_done":
        this.onApprovalDone(deviceId, msg);
        break;
      case "state":
        if (deviceId) this.onPhoneState(deviceId, msg);
        break;
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    this.onSocketGone(ws);
    try {
      ws.close(1000, "bye");
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.onSocketGone(ws);
  }

  private onSocketGone(ws: WebSocket): void {
    const deviceId = this.wsDeviceId(ws);
    if (!deviceId) return;
    const devices = this.loadDevices();
    const dev = devices.find((d) => d.id === deviceId);
    if (dev) {
      dev.lastSeen = Date.now();
      this.saveDevices(devices);
    }
    const stillOpen = this.ctx.getWebSockets("dev:" + deviceId).some((s) => s !== ws && s.readyState === 1);
    if (!stillOpen) {
      for (const [id, entry] of [...this.pending.entries()]) {
        if (entry.deviceId === deviceId) {
          this.pending.delete(id);
          entry.resolve({
            ok: false,
            code: "OFFLINE",
            error: `Phone "${dev?.name ?? deviceId}" disconnected while running the command.`,
            deviceId,
            deviceName: dev?.name,
          });
        }
      }
    }
  }

  private onHello(deviceId: string, msg: Json): void {
    const devices = this.loadDevices();
    const dev = devices.find((d) => d.id === deviceId);
    if (!dev) return;
    const d = (msg.device && typeof msg.device === "object" ? msg.device : {}) as Json;
    dev.info = {
      model: u.clip(d.model, 80),
      manufacturer: u.clip(d.manufacturer, 80),
      android: u.clip(d.android, 20),
      sdk: typeof d.sdk === "number" ? d.sdk : undefined,
      app: u.clip(d.app, 20),
      screenshot: u.clip(d.screenshot, 30),
    };
    dev.lastSeen = Date.now();
    this.updateDeviceState(dev, msg);
    this.saveDevices(devices);
  }

  private updateDeviceState(dev: DeviceRecord, msg: Json): void {
    const prev = dev.state;
    const app = msg.app && typeof msg.app === "object" ? (msg.app as Json) : undefined;
    dev.state = {
      paused: typeof msg.paused === "boolean" ? msg.paused : prev?.paused ?? false,
      app: app ? { pkg: u.clip(app.pkg, 150), label: u.clip(app.label, 80) } : prev?.app,
      battery: typeof msg.battery === "number" ? msg.battery : prev?.battery,
      charging: typeof msg.charging === "boolean" ? msg.charging : prev?.charging,
      screenOn: typeof msg.screenOn === "boolean" ? msg.screenOn : prev?.screenOn,
      updated: Date.now(),
    };
  }

  private onPhoneState(deviceId: string, msg: Json): void {
    const devices = this.loadDevices();
    const dev = devices.find((d) => d.id === deviceId);
    if (!dev) return;
    dev.lastSeen = Date.now();
    this.updateDeviceState(dev, msg);
    this.saveDevices(devices);
  }

  private sanitizeResult(msg: Json): PhoneResult {
    const r: PhoneResult = { ok: msg.ok === true };
    if (typeof msg.code === "string") r.code = u.clip(msg.code, 40);
    if (typeof msg.error === "string") r.error = u.clip(msg.error, 600);
    if (msg.data && typeof msg.data === "object") r.data = msg.data as Json;
    const a = msg.approval as Json | undefined;
    if (a && typeof a === "object" && typeof a.id === "string" && /^[a-z0-9]{6,40}$/.test(a.id)) {
      r.approval = {
        id: a.id,
        category: u.clip(a.category, 30) || "custom",
        reason: u.clip(a.reason, 300),
        title: u.clip(a.title, 160),
      };
    }
    return r;
  }

  private ownerPaused(): boolean {
    return this.kvGet<boolean>("ownerPaused") === true;
  }

  private matchesPhoneQuery(dev: DeviceRecord, query: string): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return false;
    if (dev.id.toLowerCase() === q) return true;
    if (dev.name.trim().toLowerCase() === q) return true;
    const model = typeof dev.info?.model === "string" ? dev.info.model.toLowerCase() : "";
    return dev.name.toLowerCase().includes(q) || (!!model && model.includes(q));
  }

  private resolveTargetDevice(
    auth: AgentAuth,
    targetPhone?: string,
  ): { ok: true; device: DeviceRecord } | { ok: false; result: PhoneResult } {
    const devices = this.loadDevices();
    if (auth.scope === "device") {
      const dev = devices.find((d) => d.id === auth.deviceId);
      if (!dev) {
        return { ok: false, result: { ok: false, code: "OFFLINE", error: "This phone is no longer paired." } };
      }
      if (targetPhone && !this.matchesPhoneQuery(dev, targetPhone)) {
        return {
          ok: false,
          result: {
            ok: false,
            code: "PHONE_NOT_FOUND",
            error: `This token is locked to "${dev.name}" (${dev.id}), not "${targetPhone}". Use that phone's token or the account-wide token.`,
            deviceId: dev.id,
            deviceName: dev.name,
          },
        };
      }
      return { ok: true, device: dev };
    }

    if (!devices.length) {
      return {
        ok: false,
        result: { ok: false, code: "OFFLINE", error: "No phone is paired yet. The owner has to pair one from the Mano console." },
      };
    }
    const q = targetPhone?.trim();
    if (q) {
      const ql = q.toLowerCase();
      const exactId = devices.find((d) => d.id.toLowerCase() === ql);
      if (exactId) return { ok: true, device: exactId };
      const exactName = devices.find((d) => d.name.trim().toLowerCase() === ql);
      if (exactName) return { ok: true, device: exactName };
      const partial = devices.filter((d) => this.matchesPhoneQuery(d, q));
      if (partial.length === 1) return { ok: true, device: partial[0] };
      if (partial.length > 1) {
        const list = partial.map((d) => `"${d.name}" (${d.id})`).join(", ");
        return {
          ok: false,
          result: {
            ok: false,
            code: "PHONE_REQUIRED",
            error: `Multiple phones match "${q}": ${list}. Specify the exact phone name or id.`,
          },
        };
      }
      const available = devices.map((d) => `"${d.name}" (${d.id})`).join(", ");
      return {
        ok: false,
        result: {
          ok: false,
          code: "PHONE_NOT_FOUND",
          error: `No phone matches "${q}". Available phones: ${available}.`,
        },
      };
    }
    if (devices.length === 1) return { ok: true, device: devices[0] };
    const online = devices.filter((d) => !!this.deviceWs(d.id));
    if (online.length === 1) return { ok: true, device: online[0] };
    const available = devices.map((d) => `"${d.name}" (${d.id}, ${this.deviceWs(d.id) ? "online" : "offline"})`).join(", ");
    return {
      ok: false,
      result: {
        ok: false,
        code: "PHONE_REQUIRED",
        error: `Multiple phones are paired: ${available}. Pass phone="<name>" (or call phone_list) to choose which phone to control.`,
      },
    };
  }

  /** Sends one command to a specific phone and waits for its reply. */
  private async commandForDevice(
    dev: DeviceRecord,
    action: string,
    args: Json,
    origin: Origin,
    timeoutMs = 20000,
  ): Promise<PhoneResult> {
    if (origin === "agent" && this.isDevicePaused(dev) && action !== "status") {
      return {
        ok: false,
        code: "PAUSED",
        error: `The owner paused AI control for "${dev.name}" from the Mano console. Wait until they resume it.`,
        deviceId: dev.id,
        deviceName: dev.name,
      };
    }
    const ws = this.deviceWs(dev.id);
    if (!ws) {
      return {
        ok: false,
        code: "OFFLINE",
        error: `Phone "${dev.name}" is not connected (last seen ${this.ago(dev.lastSeen)}). It needs power, Wi-Fi and the Mano accessibility service turned on.`,
        deviceId: dev.id,
        deviceName: dev.name,
      };
    }
    const id = crypto.randomUUID();
    const result = await new Promise<PhoneResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({
          ok: false,
          code: "TIMEOUT",
          error: `Phone "${dev.name}" did not answer within ${Math.round(timeoutMs / 1000)} s.`,
          deviceId: dev.id,
          deviceName: dev.name,
        });
      }, timeoutMs);
      this.pending.set(id, {
        deviceId: dev.id,
        resolve: (r) => {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve({ ...r, deviceId: dev.id, deviceName: dev.name });
        },
      });
      try {
        ws.send(JSON.stringify({ t: "cmd", id, origin, action, args }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, code: "OFFLINE", error: `Could not reach phone "${dev.name}".`, deviceId: dev.id, deviceName: dev.name });
      }
    });
    if (origin === "agent" && result.code === "APPROVAL_REQUIRED" && result.approval) {
      this.recordApproval(dev, result);
    }
    if (!(origin === "owner" && (action === "screen" || action === "status"))) {
      this.log(origin, action, args, result, dev);
    }
    return result;
  }

  private ago(ts: number): string {
    if (!ts) return "never";
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 90) return `${s} s ago`;
    if (s < 5400) return `${Math.round(s / 60)} min ago`;
    if (s < 172800) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} days ago`;
  }

  private log(origin: Origin, action: string, args: Json, r: PhoneResult, dev?: DeviceRecord | null): void {
    let what = action;
    if (action === "tap") what = args.element ? `tap #${args.element}` : `tap (${args.x},${args.y})`;
    else if (action === "type") {
      const t = String(args.text ?? "");
      what = origin === "owner" ? `type (${t.length} chars)` : `type "${u.clip(t, 40)}"`;
    } else if (action === "open") what = `open ${u.clip(args.app ?? args.url, 60)}`;
    else if (action === "key") what = `key ${u.clip(args.key, 20)}`;
    else if (action === "scroll") what = `scroll ${u.clip(args.direction, 10)}`;
    const outcome = r.ok ? "ok" : r.code ?? "error";
    this.sql.exec(
      "INSERT INTO logs (ts, origin, action, ok, summary, device_id, device_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
      Date.now(),
      origin,
      action,
      r.ok ? 1 : 0,
      `${what} → ${outcome}`,
      dev?.id ?? null,
      dev?.name ?? null,
    );
    this.sql.exec("DELETE FROM logs WHERE id <= (SELECT id FROM logs ORDER BY id DESC LIMIT 1 OFFSET 300)");
  }

  // ------------------------------------------------------------------ approvals & questions

  private recordApproval(dev: DeviceRecord, r: PhoneResult): void {
    const a = r.approval!;
    const screen = r.data?.screen as ScreenData | undefined;
    const now = Date.now();
    const app = screen?.app?.label || screen?.app?.pkg || "";
    const shot = typeof screen?.shot === "string" && screen.shot.length < 1_500_000 ? screen.shot : null;
    this.sql.exec(
      `INSERT OR REPLACE INTO requests (id, kind, status, created, expires, category, title, detail, app, shot, device_id, device_name)
       VALUES (?, 'action', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.id,
      now,
      now + APPROVAL_TTL_MS,
      a.category,
      a.title || a.reason,
      a.reason,
      u.clip(app, 100),
      shot,
      dev.id,
      dev.name,
    );
    // The screenshot is for the owner; the AI gets the text only.
    if (screen) delete screen.shot;
    this.pruneRequests();
    const cat = CATEGORY_KO[a.category] ?? "확인";
    const multi = this.loadDevices().length > 1;
    this.ctx.waitUntil(
      this.notifyOwner({
        title: multi ? `[${dev.name}] 마노: ${cat} 승인이 필요해요` : `마노: ${cat} 승인이 필요해요`,
        body: u.clip(a.title || a.reason, 140),
        url: `/app#req-${a.id}`,
        tag: a.id,
      }),
    );
  }

  private createQuestion(question: string, options: string[], dev?: DeviceRecord | null): OwnerRequestView {
    const id = u.shortId();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO requests (id, kind, status, created, expires, category, title, options, device_id, device_name)
       VALUES (?, 'question', 'pending', ?, ?, 'question', ?, ?, ?, ?)`,
      id,
      now,
      now + QUESTION_TTL_MS,
      question,
      JSON.stringify(options),
      dev?.id ?? null,
      dev?.name ?? null,
    );
    this.pruneRequests();
    const multi = this.loadDevices().length > 1;
    this.ctx.waitUntil(
      this.notifyOwner({
        title: multi && dev ? `[${dev.name}] 마노: AI가 물어봐요` : "마노: AI가 물어봐요",
        body: u.clip(question, 140),
        url: `/app#req-${id}`,
        tag: id,
      }),
    );
    return { id, kind: "question", status: "pending", title: question, created: now, expires: now + QUESTION_TTL_MS };
  }

  private pruneRequests(): void {
    this.sql.exec("DELETE FROM requests WHERE id NOT IN (SELECT id FROM requests ORDER BY created DESC LIMIT 100)");
    // Screenshots are only kept for a day.
    this.sql.exec("UPDATE requests SET shot = NULL WHERE shot IS NOT NULL AND created < ?", Date.now() - 86400_000);
  }

  private getRequest(id: string): RequestRow | null {
    const rows = this.sql.exec<RequestRow>("SELECT * FROM requests WHERE id = ?", id).toArray();
    if (!rows.length) return null;
    const row = rows[0];
    const now = Date.now();
    if (row.status === "pending" && now > row.expires) {
      row.status = "expired";
      this.sql.exec("UPDATE requests SET status = 'expired' WHERE id = ?", id);
      if (row.kind === "action") this.deviceWs(row.device_id)?.send(JSON.stringify({ t: "approval", id, approve: false }));
    } else if (row.status === "approved" && now > row.expires + 60_000) {
      row.status = "failed";
      row.result = "The phone did not report back after the approval.";
      this.sql.exec("UPDATE requests SET status = 'failed', result = ? WHERE id = ?", row.result, id);
    }
    return row;
  }

  private viewOf(row: RequestRow): OwnerRequestView {
    const v: OwnerRequestView = {
      id: row.id,
      kind: row.kind === "question" ? "question" : "action",
      status: row.status,
      title: row.title,
      created: row.created,
      expires: row.expires,
    };
    if (row.detail) v.detail = row.detail;
    if (row.answer) v.answer = row.answer;
    if (row.result) v.result = row.result;
    return v;
  }

  private notifyChange(id: string): void {
    const set = this.waiters.get(id);
    if (!set) return;
    this.waiters.delete(id);
    for (const fn of set) fn();
  }

  private waitForChange(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let set = this.waiters.get(id);
      if (!set) {
        set = new Set();
        this.waiters.set(id, set);
      }
      const done = () => {
        clearTimeout(timer);
        set!.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      set.add(done);
    });
  }

  private async waitForRequest(id: string, timeoutMs: number): Promise<OwnerRequestView | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = this.getRequest(id);
      if (!row) return null;
      const settled = row.status !== "pending" && row.status !== "approved";
      const left = deadline - Date.now();
      if (settled || left <= 0) return this.viewOf(row);
      // Wake up at the deadline or when the request changes, whichever is first.
      await this.waitForChange(id, Math.min(left, Math.max(1000, row.expires - Date.now() + 50)));
    }
  }

  private decide(id: string, decision: string, answer: string): { status: number; body: Json } {
    const row = this.getRequest(id);
    if (!row) return { status: 404, body: { error: "not_found" } };
    if (row.status !== "pending") return { status: 409, body: { error: "already_decided", status: row.status } };
    const now = Date.now();
    let status: string;
    let result: string | null = null;
    if (row.kind === "question") {
      if (decision === "deny") status = "denied";
      else {
        if (!answer.trim()) return { status: 400, body: { error: "answer_required" } };
        status = "answered";
      }
    } else if (decision === "approve") {
      const ws = this.deviceWs(row.device_id);
      if (ws) {
        status = "approved";
        ws.send(JSON.stringify({ t: "approval", id, approve: true }));
      } else {
        status = "failed";
        result = "The phone was offline when the owner approved.";
      }
    } else {
      status = "denied";
      this.deviceWs(row.device_id)?.send(JSON.stringify({ t: "approval", id, approve: false }));
    }
    this.sql.exec(
      "UPDATE requests SET status = ?, answer = ?, result = ?, decided = ? WHERE id = ?",
      status,
      row.kind === "question" && status === "answered" ? u.clip(answer, 1000) : null,
      result,
      now,
      id,
    );
    this.sql.exec(
      "INSERT INTO logs (ts, origin, action, ok, summary, device_id, device_name) VALUES (?, 'owner', 'decide', 1, ?, ?, ?)",
      now,
      `${row.kind === "question" ? "answer" : "approval"} ${id} → ${status}`,
      row.device_id,
      row.device_name,
    );
    this.notifyChange(id);
    return { status: 200, body: { ok: true, status } };
  }

  private onApprovalDone(deviceId: string | null, msg: Json): void {
    const id = typeof msg.id === "string" ? msg.id : "";
    const row = id ? this.getRequest(id) : null;
    if (!row || row.kind !== "action") return;
    if (row.device_id && deviceId && row.device_id !== deviceId) return;
    if (row.status !== "approved" && row.status !== "pending") return;
    const status = msg.ok === true ? "done" : "failed";
    const result = u.clip(msg.message, 1000) || (status === "done" ? "Done." : "Failed.");
    this.sql.exec("UPDATE requests SET status = ?, result = ? WHERE id = ?", status, result, id);
    this.sql.exec(
      "INSERT INTO logs (ts, origin, action, ok, summary, device_id, device_name) VALUES (?, 'agent', 'approved', ?, ?, ?, ?)",
      Date.now(),
      status === "done" ? 1 : 0,
      `approved action ${id} → ${status}`,
      row.device_id,
      row.device_name,
    );
    this.notifyChange(id);
  }

  // ------------------------------------------------------------------ notifications

  private async vapidKeys(): Promise<VapidKeys> {
    let keys = this.kvGet<VapidKeys>("vapid");
    if (!keys) {
      keys = await generateVapidKeys();
      this.kvSet("vapid", keys);
    }
    return keys;
  }

  private async notifyOwner(n: { title: string; body: string; url: string; tag?: string }): Promise<void> {
    const subs = this.kvGet<StoredSub[]>("pushSubs") ?? [];
    const origin = this.kvGet<string>("origin") ?? "";
    if (subs.length) {
      const keys = await this.vapidKeys();
      const subject = origin.startsWith("https://") ? origin : "mailto:sonbal@example.invalid";
      const results = await Promise.allSettled(subs.map((s) => sendWebPush(s, n, keys, subject)));
      const gone = new Set<string>();
      results.forEach((r, i) => {
        if (r.status === "fulfilled" && r.value.gone) gone.add(subs[i].endpoint);
        if (r.status === "rejected") console.warn("push failed", String(r.reason));
      });
      if (gone.size) this.kvSet("pushSubs", subs.filter((s) => !gone.has(s.endpoint)));
    }
    const topic = this.kvGet<string>("ntfyTopic");
    if (topic) {
      const server = (this.env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
      try {
        // Keep the text generic: ntfy topics are readable by anyone who knows the name.
        await fetch(server, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            topic,
            title: "마노",
            message: "확인할 요청이 있어요. 눌러서 열기",
            click: origin ? origin + n.url : undefined,
            priority: 4,
            tags: ["robot"],
          }),
        });
      } catch (e) {
        console.warn("ntfy failed", String(e));
      }
    }
  }

  // ------------------------------------------------------------------ pairing

  private async pairDevice(req: Request): Promise<Response> {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const body = (await req.json().catch(() => ({}))) as Json;
    const code = typeof body.code === "string" ? body.code : "";
    if (!code || code.length > 100) return u.json({ error: "invalid_code" }, { status: 400 });
    const h = await u.hashToken(code);
    const rows = this.sql
      .exec<{ expires: number; meta: string | null }>("SELECT expires, meta FROM codes WHERE h = ? AND kind = 'pair'", h)
      .toArray();
    if (!rows.length || rows[0].expires < Date.now()) {
      return u.json({ error: "invalid_or_expired_code" }, { status: 400 });
    }
    const devices = this.loadDevices();
    if (devices.length >= MAX_DEVICES) {
      return u.json({ error: "too_many_devices", max: MAX_DEVICES }, { status: 400 });
    }
    this.sql.exec("DELETE FROM codes WHERE h = ?", h);
    let requestedName = typeof body.name === "string" ? body.name : "";
    if (!requestedName && rows[0].meta) {
      try {
        const meta = JSON.parse(rows[0].meta) as { name?: string };
        if (typeof meta.name === "string") requestedName = meta.name;
      } catch {
        /* ignore */
      }
    }
    const token = this.secret(32);
    const d = (body.device && typeof body.device === "object" ? body.device : {}) as Json;
    const info: Json = {
      model: u.clip(d.model, 80),
      manufacturer: u.clip(d.manufacturer, 80),
      android: u.clip(d.android, 20),
    };
    const dev: DeviceRecord = {
      id: u.shortId(),
      name: this.defaultDeviceName(info, devices, requestedName),
      tokenHash: await u.hashToken(token),
      agentToken: this.secret(32),
      pairedAt: Date.now(),
      lastSeen: 0,
      paused: false,
      info,
    };
    devices.push(dev);
    this.saveDevices(devices);
    this.rememberOrigin(req);
    return u.json({ token, deviceId: dev.id, deviceName: dev.name, name: "sonbal", version: u.SERVER_VERSION });
  }

  /**
   * The paired phone shows the owner how to connect an AI (address, token, guides) right in the app.
   * Authenticated with the phone's own device token; returns this phone's dedicated AI token and guides.
   */
  private async deviceAgentInfo(req: Request, url: URL): Promise<Response> {
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    const dev = await this.authenticateDeviceToken(u.bearerToken(req));
    if (!dev) {
      return u.json({ error: "unauthorized" }, { status: 401 });
    }
    const t = dev.agentToken;
    return u.json({
      deviceId: dev.id,
      deviceName: dev.name,
      mcpUrl: `${url.origin}/mcp/${t}`,
      token: t,
      pickleBrief: pickleBrief(url.origin, { deviceName: dev.name }),
      rolePrompt: rolePrompt({ deviceName: dev.name }),
      console: `${url.origin}/app`,
    });
  }

  private async newCode(kind: "pair" | "login", ttl: number, meta?: Json): Promise<{ code: string; expires: number }> {
    const code = this.secret(24);
    const expires = Date.now() + ttl;
    this.sql.exec("DELETE FROM codes WHERE expires < ?", Date.now());
    this.sql.exec(
      "INSERT INTO codes (h, kind, expires, meta) VALUES (?, ?, ?, ?)",
      await u.hashToken(code),
      kind,
      expires,
      meta ? JSON.stringify(meta) : null,
    );
    return { code, expires };
  }

  // ------------------------------------------------------------------ owner login

  private clientIp(req: Request): string {
    return req.headers.get("CF-Connecting-IP") ?? "local";
  }

  private loginBlocked(ip: string): boolean {
    const since = Date.now() - 15 * 60_000;
    this.sql.exec("DELETE FROM login_fails WHERE since < ?", since);
    const mine = this.sql.exec<{ count: number }>("SELECT count FROM login_fails WHERE ip = ?", ip).toArray();
    const total = this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(count), 0) AS n FROM login_fails").one().n;
    return (mine.length > 0 && mine[0].count >= 10) || total >= 100;
  }

  private recordLoginFail(ip: string): void {
    this.sql.exec(
      "INSERT INTO login_fails (ip, count, since) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET count = count + 1",
      ip,
      Date.now(),
    );
  }

  /** Log in, or (signup=true) claim this account. The router has already checked the username and sign-up limits. */
  private async login(req: Request, signup: boolean): Promise<Response> {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const form = req.headers.get("X-Mano-Form") === "1";
    const page = "/login"; // login.js opens the sign-up form for sign-up errors
    const fail = (error: string, status: number) =>
      form ? new Response(null, { status: 303, headers: { Location: `${page}?error=${error}` } }) : u.json({ error }, { status });
    const b = (await req.json().catch(() => ({}))) as Json;
    const username = u.normalizeUsername(b.username);
    const password = typeof b.password === "string" ? b.password : "";
    if (!username || !this.acct) return fail("wrong_password", 401);
    if (signup) {
      if (this.configured()) return fail("taken", 409);
      if (password.length < 8) return fail("weak_password", 400);
      this.kvSet("password", await u.hashPassword(password));
      this.kvSet("username", username);
      this.kvSet("createdAt", Date.now());
      this.kvSet("agreedAt", Date.now()); // terms + privacy policy + 14 or older (checked by the router)
      return this.startSession(req, form ? "/app" : null);
    }
    const ip = this.clientIp(req);
    if (this.loginBlocked(ip)) return fail("too_many_attempts", 429);
    const rec = this.kvGet<u.PasswordRecord>("password");
    // Unknown usernames take the same path (and time) as wrong passwords.
    const ok = await u.checkPassword(password, rec ?? (await u.hashPassword("no-such-account")));
    if (!rec || !ok) {
      this.recordLoginFail(ip);
      return fail("wrong_password", 401);
    }
    this.sql.exec("DELETE FROM login_fails WHERE ip = ?", ip);
    return this.startSession(req, form ? "/app" : null);
  }

  private async startSession(req: Request, redirectTo: string | null): Promise<Response> {
    const token = this.secret(32);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO sessions (h, created, last, ua) VALUES (?, ?, ?, ?)",
      await u.hashToken(token),
      now,
      now,
      u.clip(req.headers.get("User-Agent"), 200),
    );
    this.sql.exec("DELETE FROM sessions WHERE last < ?", now - SESSION_IDLE_MS);
    this.ensureAgentToken();
    this.rememberOrigin(req);
    const cookie = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_IDLE_MS / 1000)}`;
    if (redirectTo) return new Response(null, { status: 303, headers: { Location: redirectTo, "Set-Cookie": cookie } });
    return u.json({ ok: true }, { headers: { "Set-Cookie": cookie } });
  }

  private async ownerSession(req: Request): Promise<boolean> {
    const token = u.parseCookies(req)[SESSION_COOKIE];
    if (!token) return false;
    const h = await u.hashToken(token);
    const rows = this.sql.exec<{ last: number }>("SELECT last FROM sessions WHERE h = ?", h).toArray();
    if (!rows.length) return false;
    const now = Date.now();
    if (rows[0].last < now - SESSION_IDLE_MS) {
      this.sql.exec("DELETE FROM sessions WHERE h = ?", h);
      return false;
    }
    if (rows[0].last < now - 3600_000) this.sql.exec("UPDATE sessions SET last = ? WHERE h = ?", now, h);
    return true;
  }

  private async logout(req: Request): Promise<Response> {
    const token = u.parseCookies(req)[SESSION_COOKIE];
    if (token) this.sql.exec("DELETE FROM sessions WHERE h = ?", await u.hashToken(token));
    return new Response(null, {
      status: 303,
      headers: { Location: "/login", "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` },
    });
  }

  /** One-time login links let the owner open the console on their main phone by scanning a QR code. */
  private async loginLink(req: Request, code: string): Promise<Response> {
    const h = await u.hashToken(code);
    const valid = () =>
      this.sql
        .exec<{ expires: number }>("SELECT expires FROM codes WHERE h = ? AND kind = 'login'", h)
        .toArray()
        .some((r) => r.expires >= Date.now());
    if (req.method === "POST") {
      if (!valid()) return new Response(null, { status: 303, headers: { Location: "/login?error=link_expired" } });
      this.sql.exec("DELETE FROM codes WHERE h = ?", h);
      return this.startSession(req, "/app");
    }
    // GET only shows a button, so link previews in chat apps cannot use up the code.
    const ok = valid();
    const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>마노 로그인</title><link rel="stylesheet" href="/assets/app.css"></head><body class="center"><main class="card narrow">
<h1>마노 관리 페이지</h1>${
      ok
        ? `<p>이 기기에서 로그인할까요? 승인 요청 알림을 이 기기로 받을 수 있어요.</p><form method="post"><button class="primary big" type="submit">이 기기에서 로그인</button></form>`
        : `<p>링크가 만료됐어요. 관리 페이지에서 로그인 QR을 다시 만들어 주세요.</p><p><a href="/login">비밀번호로 로그인</a></p>`
    }</main></body></html>`;
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      },
    });
  }

  private ensureAgentToken(): string {
    let t = this.kvGet<string>("agentToken");
    if (!t) {
      t = this.secret(32);
      this.kvSet("agentToken", t);
    }
    return t;
  }

  // ------------------------------------------------------------------ AI-facing endpoints

  private async resolveAgentAuth(req: Request, pathToken: string | null): Promise<AgentAuth | null> {
    const token = pathToken || u.bearerToken(req);
    if (!token) return null;
    for (const dev of this.loadDevices()) {
      if (dev.agentToken && (await u.safeEqual(token, dev.agentToken))) {
        return { scope: "device", deviceId: dev.id };
      }
    }
    const expected = this.kvGet<string>("agentToken");
    if (expected && (await u.safeEqual(token, expected))) {
      return { scope: "account" };
    }
    return null;
  }

  private phoneSummary(dev: DeviceRecord): PhoneSummary {
    const st = dev.state;
    const model = [dev.info?.manufacturer, dev.info?.model].filter((v) => typeof v === "string" && v.trim()).join(" ").trim();
    return {
      id: dev.id,
      name: dev.name,
      online: !!this.deviceWs(dev.id),
      last_seen: dev.lastSeen ? this.ago(dev.lastSeen) : "never",
      paused: this.isDevicePaused(dev) || (st?.paused ?? false),
      model: model || undefined,
      app: st?.app?.label ?? st?.app?.pkg ?? null,
      battery: st?.battery ?? null,
      charging: st?.charging ?? null,
    };
  }

  private agentBackend(auth: AgentAuth): ToolBackend {
    return {
      listPhones: () => {
        const devices = this.loadDevices();
        const visible = auth.scope === "device" ? devices.filter((d) => d.id === auth.deviceId) : devices;
        return visible.map((d) => this.phoneSummary(d));
      },
      phone: async (action, args, targetPhone, timeoutMs) => {
        const resolved = this.resolveTargetDevice(auth, targetPhone);
        if (!resolved.ok) return resolved.result;
        return this.commandForDevice(resolved.device, action, args, "agent", timeoutMs);
      },
      askOwner: async (question, options, targetPhone) => {
        const resolved = this.resolveTargetDevice(auth, targetPhone);
        return this.createQuestion(question, options, resolved.ok ? resolved.device : null);
      },
      waitForOwner: (id, ms) => this.waitForRequest(id, ms),
      serverStatus: (targetPhone) => {
        const devices = this.loadDevices();
        const visible = auth.scope === "device" ? devices.filter((d) => d.id === auth.deviceId) : devices;
        const resolved = this.resolveTargetDevice(auth, targetPhone);
        const dev = resolved.ok ? resolved.device : this.primaryDevice(visible);
        const st = dev?.state;
        const pending = this.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending' AND expires > ?", Date.now())
          .one().n;
        return {
          scope: auth.scope,
          phone_count: visible.length,
          phone_paired: !!dev,
          phone_id: dev?.id ?? null,
          phone_name: dev?.name ?? null,
          phone_online: dev ? !!this.deviceWs(dev.id) : false,
          last_seen: dev?.lastSeen ? this.ago(dev.lastSeen) : "never",
          paused_by_owner_console: dev ? this.isDevicePaused(dev) : this.ownerPaused(),
          paused_on_phone: st?.paused ?? false,
          pending_owner_requests: pending,
          ...(visible.length > 1 ? { phones: visible.map((d) => this.phoneSummary(d)) } : {}),
        };
      },
    };
  }

  /**
   * Remembers when an AI last reached this account with a valid token (any MCP or REST call, even before
   * it uses a phone tool): the console shows "AI connected" from this. Written at most once a minute.
   */
  private noteAgentSeen(): void {
    const now = Date.now();
    if (now - this.agentSeenAt < 60_000) return;
    this.agentSeenAt = now;
    const seen = this.kvGet<{ first: number; last: number }>("aiSeen");
    this.kvSet("aiSeen", { first: seen?.first ?? now, last: now });
  }

  private runAgentTool(auth: AgentAuth, name: string, args: Json): Promise<ToolOutput> {
    return runTool(name, args, this.agentBackend(auth));
  }

  private async mcp(req: Request, p: string): Promise<Response> {
    const self = new URL(req.url).origin;
    if (req.method === "OPTIONS") {
      return handleMcpHttp(req, {
        callTool: async () => ({ content: [], isError: true }),
        isAllowedOrigin: (o) => this.isAllowedOrigin(o, self),
      });
    }
    const pathToken = p.startsWith("/mcp/") ? decodeURIComponent(p.slice(5)) : null;
    const auth = await this.resolveAgentAuth(req, pathToken);
    if (!auth) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: missing or wrong Mano token" } }),
        { status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="sonbal"' } },
      );
    }
    this.noteAgentSeen();
    const host: McpHost = {
      callTool: (name, args) => this.runAgentTool(auth, name, args),
      isAllowedOrigin: (o) => this.isAllowedOrigin(o, self),
    };
    return handleMcpHttp(req, host);
  }

  private async rest(req: Request, p: string): Promise<Response> {
    const self = new URL(req.url).origin;
    const origin = req.headers.get("Origin");
    const cors: Record<string, string> =
      origin && this.isAllowedOrigin(origin, self)
        ? {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            Vary: "Origin",
          }
        : {};
    if (origin && !cors["Access-Control-Allow-Origin"]) return u.json({ error: "origin_not_allowed" }, { status: 403 });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const reqUrl = new URL(req.url);
    // The manual holds no secrets, so agents can read it before they have the token.
    if (p === "/api/v1/guide") {
      return new Response(agentGuide(reqUrl.origin), {
        headers: { ...cors, "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const auth = await this.resolveAgentAuth(req, null);
    if (!auth) {
      return u.json({ error: "unauthorized" }, { status: 401, headers: { ...cors, "WWW-Authenticate": 'Bearer realm="sonbal"' } });
    }
    this.noteAgentSeen();
    if (p === "/api/v1/health") {
      const devices = this.loadDevices();
      const visible = auth.scope === "device" ? devices.filter((d) => d.id === auth.deviceId) : devices;
      const dev = this.primaryDevice(visible);
      const st = dev?.state;
      return u.json(
        {
          ok: true,
          name: "mano",
          version: u.SERVER_VERSION,
          scope: auth.scope,
          phone: {
            id: dev?.id ?? null,
            name: dev?.name ?? null,
            paired: !!dev,
            online: dev ? !!this.deviceWs(dev.id) : false,
            last_seen: dev?.lastSeen ? this.ago(dev.lastSeen) : "never",
            app: st?.app?.label ?? st?.app?.pkg ?? null,
            battery: st?.battery ?? null,
          },
          phones: visible.map((d) => this.phoneSummary(d)),
          paused: dev ? this.isDevicePaused(dev) || (st?.paused ?? false) : this.ownerPaused(),
          guide: `${reqUrl.origin}/api/v1/guide`,
        },
        { headers: cors },
      );
    }
    if (p.startsWith("/api/v1/screenshots/")) {
      const id = p.slice("/api/v1/screenshots/".length).replace(/\.jpg$/, "");
      const jpeg = this.recentShots.get(id);
      if (!jpeg) return u.json({ error: "screenshot_expired" }, { status: 404, headers: cors });
      return new Response(jpeg, { headers: { ...cors, "Content-Type": "image/jpeg", "Cache-Control": "no-store" } });
    }
    if (p === "/api/v1/tools") {
      return u.json(
        { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) },
        { headers: cors },
      );
    }
    if (!p.startsWith("/api/v1/tools/")) return u.json({ error: "not_found" }, { status: 404, headers: cors });
    const name = decodeURIComponent(p.slice("/api/v1/tools/".length));
    if (!TOOLS.some((t) => t.name === name)) return u.json({ error: "unknown_tool" }, { status: 404, headers: cors });
    if (req.method !== "POST") return u.json({ error: "use_post" }, { status: 405, headers: cors });
    const body = await req.json().catch(() => ({}));
    const args = body && typeof body === "object" && !Array.isArray(body) ? (body as Json) : {};
    const out = await this.runAgentTool(auth, name, args);
    const textOut = out.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    let data = (out.raw ?? null) as Json | null;
    // A screenshot inline is ~100 KB of base64, too much for chat-style agents: hand out a short-lived link
    // instead, unless the caller asks for the bytes with ?inline_image=1.
    const image = data && typeof data === "object" ? (data.image as { mimeType: string; data: string } | undefined) : undefined;
    if (image?.data && reqUrl.searchParams.get("inline_image") !== "1") {
      const id = u.randomToken(12);
      this.recentShots.set(id, u.base64ToBytes(image.data));
      while (this.recentShots.size > 8) this.recentShots.delete(this.recentShots.keys().next().value as string);
      data = { ...data, image: { mimeType: image.mimeType, url: `${reqUrl.origin}/api/v1/screenshots/${id}.jpg` } };
    }
    return u.json({ ok: !out.isError, text: textOut, data }, { headers: cors });
  }

  private openapi(url: URL): Response {
    const paths: Json = {};
    for (const t of TOOLS) {
      paths[`/api/v1/tools/${t.name}`] = {
        post: {
          operationId: t.name,
          summary: t.title,
          description: t.description,
          requestBody: { required: false, content: { "application/json": { schema: t.inputSchema } } },
          responses: {
            "200": {
              description: "Tool result",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      text: { type: "string", description: "Human/LLM readable result" },
                      data: { description: "Structured result (screen elements, request status, …)" },
                    },
                  },
                },
              },
            },
          },
        },
      };
    }
    return u.json({
      openapi: "3.1.0",
      info: {
        title: "Mano phone control",
        version: u.SERVER_VERSION,
        description:
          "Operate the owner's spare Android phone(s). Payments, identity verification and finance apps require the owner's approval.",
      },
      servers: [{ url: url.origin }],
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
      security: [{ bearerAuth: [] }],
      paths,
    });
  }

  // ------------------------------------------------------------------ owner console API

  private closeDeviceSockets(deviceId: string | null, reason: string): void {
    const sockets = deviceId ? this.ctx.getWebSockets("dev:" + deviceId) : this.ctx.getWebSockets("device");
    for (const ws of sockets) {
      try {
        ws.send(JSON.stringify({ t: "bye", reason: "unpaired" }));
        ws.close(4001, reason);
      } catch {
        /* ignore */
      }
    }
  }

  private async ownerApi(req: Request, url: URL): Promise<Response> {
    if (!(await this.ownerSession(req))) return u.json({ error: "login_required" }, { status: 401 });
    const method = req.method;
    if (method !== "GET" && method !== "HEAD" && req.headers.get("X-Sonbal") !== "1") {
      return u.json({ error: "csrf_check_failed" }, { status: 403 });
    }
    const p = url.pathname.slice("/owner/api/".length);
    const body = async (): Promise<Json> => {
      const b = await req.json().catch(() => ({}));
      return b && typeof b === "object" && !Array.isArray(b) ? (b as Json) : {};
    };

    if (p === "state" && method === "GET") return u.json(await this.ownerState(url));

    let m = /^requests\/([a-z0-9]{6,40})\/shot$/.exec(p);
    if (m && method === "GET") {
      const row = this.getRequest(m[1]);
      if (!row?.shot) return new Response("Not found", { status: 404 });
      return new Response(u.base64ToBytes(row.shot), {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
      });
    }
    m = /^requests\/([a-z0-9]{6,40})$/.exec(p);
    if (m && method === "POST") {
      const b = await body();
      const r = this.decide(m[1], String(b.decision ?? ""), typeof b.answer === "string" ? b.answer : "");
      return u.json(r.body, { status: r.status });
    }

    m = /^devices\/([a-z0-9]{6,40})\/rename$/.exec(p);
    if (m && method === "POST") {
      const b = await body();
      const rawName = typeof b.name === "string" ? b.name.trim() : "";
      if (!rawName || rawName.length > 40) return u.json({ error: "invalid_name" }, { status: 400 });
      const devices = this.loadDevices();
      const dev = devices.find((d) => d.id === m![1]);
      if (!dev) return u.json({ error: "device_not_found" }, { status: 404 });
      dev.name = this.uniqueDeviceName(rawName, devices, dev.id);
      this.saveDevices(devices);
      return u.json({ ok: true, id: dev.id, name: dev.name });
    }

    m = /^devices\/([a-z0-9]{6,40})\/agent-token$/.exec(p);
    if (m && method === "POST") {
      const devices = this.loadDevices();
      const dev = devices.find((d) => d.id === m![1]);
      if (!dev) return u.json({ error: "device_not_found" }, { status: 404 });
      const t = this.secret(32);
      dev.agentToken = t;
      this.saveDevices(devices);
      return u.json({ ok: true, deviceId: dev.id, mcpUrl: `${url.origin}/mcp/${t}`, token: t });
    }

    if (p === "pause" && method === "POST") {
      const b = await body();
      const paused = b.paused === true;
      const deviceId = typeof b.deviceId === "string" && b.deviceId.trim() ? b.deviceId.trim() : null;
      const devices = this.loadDevices();
      if (deviceId) {
        const dev = devices.find((d) => d.id === deviceId);
        if (!dev) return u.json({ error: "device_not_found" }, { status: 404 });
        dev.paused = paused;
        this.saveDevices(devices);
        this.deviceWs(dev.id)?.send(JSON.stringify({ t: "set", paused: this.isDevicePaused(dev) }));
        this.sql.exec(
          "INSERT INTO logs (ts, origin, action, ok, summary, device_id, device_name) VALUES (?, 'owner', 'pause', 1, ?, ?, ?)",
          Date.now(),
          paused ? "AI paused from console" : "AI resumed from console",
          dev.id,
          dev.name,
        );
        return u.json({ ok: true, deviceId: dev.id, paused });
      }
      this.kvSet("ownerPaused", paused);
      for (const dev of devices) {
        this.deviceWs(dev.id)?.send(JSON.stringify({ t: "set", paused: this.isDevicePaused(dev) }));
      }
      this.sql.exec(
        "INSERT INTO logs (ts, origin, action, ok, summary) VALUES (?, 'owner', 'pause', 1, ?)",
        Date.now(),
        paused ? "AI paused from console" : "AI resumed from console",
      );
      return u.json({ ok: true, paused });
    }

    if (p === "pair" && method === "POST") {
      const b = await body();
      const name = typeof b.name === "string" ? u.clip(b.name.trim(), 40) : "";
      const { code, expires } = await this.newCode("pair", PAIR_CODE_TTL_MS, name ? { name } : undefined);
      return u.json({ url: `${url.origin}/p/${code}`, expires });
    }

    if (p === "login-link" && method === "POST") {
      const { code, expires } = await this.newCode("login", LOGIN_LINK_TTL_MS);
      return u.json({ url: `${url.origin}/login/link/${code}`, expires });
    }

    if (p === "qr" && method === "GET") {
      const text = url.searchParams.get("text") ?? "";
      if (!text || text.length > 600) return new Response("bad text", { status: 400 });
      const svg = renderSVG(text, { ecc: "M", border: 2 });
      return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
    }

    if (p === "unpair" && method === "POST") {
      const b = await body();
      const deviceId = typeof b.deviceId === "string" && b.deviceId.trim() ? b.deviceId.trim() : null;
      if (deviceId) {
        const devices = this.loadDevices();
        const next = devices.filter((d) => d.id !== deviceId);
        if (next.length === devices.length) return u.json({ error: "device_not_found" }, { status: 404 });
        this.saveDevices(next);
        this.closeDeviceSockets(deviceId, "unpaired by owner");
        return u.json({ ok: true, deviceId });
      }
      this.saveDevices([]);
      this.kvDel("device");
      this.kvDel("phoneState");
      this.closeDeviceSockets(null, "unpaired by owner");
      return u.json({ ok: true });
    }

    if (p === "delete-account" && method === "POST") {
      const b = await body();
      const rec = this.kvGet<u.PasswordRecord>("password");
      if (!rec || !(await u.checkPassword(typeof b.password === "string" ? b.password : "", rec))) {
        return u.json({ error: "wrong_password" }, { status: 403 });
      }
      await this.deleteEverything();
      return u.json(
        { ok: true },
        { headers: { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` } },
      );
    }

    if (p === "password" && method === "POST") {
      const b = await body();
      const rec = this.kvGet<u.PasswordRecord>("password");
      const next = typeof b.next === "string" ? b.next : "";
      if (!rec || !(await u.checkPassword(typeof b.current === "string" ? b.current : "", rec))) {
        return u.json({ error: "wrong_password" }, { status: 403 });
      }
      if (next.length < 8) return u.json({ error: "weak_password" }, { status: 400 });
      this.kvSet("password", await u.hashPassword(next));
      // Other devices have to log in again with the new password.
      const mine = u.parseCookies(req)[SESSION_COOKIE];
      this.sql.exec("DELETE FROM sessions WHERE h != ?", mine ? await u.hashToken(mine) : "");
      return u.json({ ok: true });
    }

    if (p === "agent-token" && method === "POST") {
      const t = this.secret(32);
      this.kvSet("agentToken", t);
      return u.json({ ok: true, mcpUrl: `${url.origin}/mcp/${t}`, token: t });
    }

    if (p === "control" && method === "POST") {
      const b = await body();
      const action = String(b.action ?? "");
      if (!OWNER_ACTIONS.has(action)) return u.json({ error: "unknown_action" }, { status: 400 });
      const args = b.args && typeof b.args === "object" ? (b.args as Json) : {};
      const devices = this.loadDevices();
      const deviceId = typeof b.deviceId === "string" && b.deviceId.trim() ? b.deviceId.trim() : null;
      const dev = deviceId ? devices.find((d) => d.id === deviceId) ?? null : this.primaryDevice(devices);
      if (!dev) {
        return u.json({ ok: false, code: "OFFLINE", error: "No phone is paired yet." });
      }
      const r = await this.commandForDevice(dev, action, args, "owner", action === "open" || action === "wait" ? 25000 : 20000);
      return u.json(r);
    }

    if (p === "push/key" && method === "GET") {
      return u.json({ publicKey: (await this.vapidKeys()).publicKey });
    }
    if (p === "push/subscribe" && method === "POST") {
      const b = await body();
      if (!validSubscription(b.subscription)) return u.json({ error: "invalid_subscription" }, { status: 400 });
      const s = b.subscription;
      const subs = (this.kvGet<StoredSub[]>("pushSubs") ?? []).filter((x) => x.endpoint !== s.endpoint);
      subs.push({ endpoint: s.endpoint, keys: s.keys, created: Date.now(), ua: u.clip(req.headers.get("User-Agent"), 120) });
      this.kvSet("pushSubs", subs.slice(-10));
      return u.json({ ok: true, count: Math.min(subs.length, 10) });
    }
    if (p === "push/unsubscribe" && method === "POST") {
      const endpoint = String((await body()).endpoint ?? "");
      const subs = (this.kvGet<StoredSub[]>("pushSubs") ?? []).filter((x) => x.endpoint !== endpoint);
      this.kvSet("pushSubs", subs);
      return u.json({ ok: true, count: subs.length });
    }
    if (p === "push/test" && method === "POST") {
      await this.notifyOwner({ title: "마노 테스트 알림", body: "이렇게 승인 요청이 와요 👋", url: "/app", tag: "test" });
      return u.json({ ok: true });
    }

    if (p === "ntfy" && method === "POST") {
      const topic = String((await body()).topic ?? "").trim();
      if (topic && !/^[A-Za-z0-9_-]{12,64}$/.test(topic)) {
        return u.json({ error: "topic_must_be_12_to_64_letters_digits_dash_underscore" }, { status: 400 });
      }
      if (topic) this.kvSet("ntfyTopic", topic);
      else this.kvDel("ntfyTopic");
      return u.json({ ok: true, topic: topic || null });
    }

    if (p === "logout-all" && method === "POST") {
      this.sql.exec("DELETE FROM sessions");
      return u.json({ ok: true });
    }

    return u.json({ error: "not_found" }, { status: 404 });
  }

  private async ownerState(url: URL): Promise<Json> {
    const devices = this.loadDevices();
    const primary = this.primaryDevice(devices);
    const token = this.ensureAgentToken();
    const now = Date.now();
    // Apply lazy expiry before listing.
    for (const r of this.sql
      .exec<{ id: string }>("SELECT id FROM requests WHERE status IN ('pending','approved')")
      .toArray()) {
      this.getRequest(r.id);
    }
    const requests = this.sql
      .exec<RequestRow>(
        `SELECT id, kind, status, created, expires, category, title, detail, app, options, answer, result,
                CASE WHEN shot IS NULL THEN NULL ELSE 'y' END AS shot, decided, device_id, device_name
         FROM requests ORDER BY (status = 'pending') DESC, created DESC LIMIT 30`,
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        created: r.created,
        expires: r.expires,
        category: r.category,
        title: r.title,
        detail: r.detail,
        app: r.app,
        options: r.options ? (JSON.parse(r.options) as string[]) : [],
        answer: r.answer,
        result: r.result,
        hasShot: r.shot === "y",
        decided: r.decided,
        deviceId: r.device_id,
        deviceName: r.device_name,
      }));
    const logs = this.sql
      .exec<{ ts: number; origin: string; action: string; ok: number; summary: string; device_id: string | null; device_name: string | null }>(
        "SELECT ts, origin, action, ok, summary, device_id, device_name FROM logs ORDER BY id DESC LIMIT 60",
      )
      .toArray()
      .map((l) => ({
        ts: l.ts,
        origin: l.origin,
        action: l.action,
        ok: l.ok,
        summary: l.summary,
        deviceId: l.device_id,
        deviceName: l.device_name,
      }));
    const subs = this.kvGet<StoredSub[]>("pushSubs") ?? [];
    // Accounts that used an AI before "aiSeen" existed still have agent rows in the log.
    const seen = this.kvGet<{ first: number; last: number }>("aiSeen");
    const agentRows = this.sql
      .exec<{ first: number | null; last: number | null }>("SELECT MIN(ts) AS first, MAX(ts) AS last FROM logs WHERE origin = 'agent'")
      .one();
    const ai = {
      firstSeen: seen?.first ?? agentRows.first ?? null,
      lastSeen: Math.max(seen?.last ?? 0, agentRows.last ?? 0) || null,
    };
    const deviceViews = devices.map((dev) => ({
      id: dev.id,
      name: dev.name,
      pairedAt: dev.pairedAt,
      lastSeen: dev.lastSeen,
      info: dev.info,
      online: !!this.deviceWs(dev.id),
      paused: { owner: dev.paused === true, global: this.ownerPaused(), phone: dev.state?.paused ?? false },
      phone: dev.state ?? null,
      agent: {
        mcpUrl: `${url.origin}/mcp/${dev.agentToken}`,
        token: dev.agentToken,
        restBase: `${url.origin}/api/v1/tools`,
        openapi: `${url.origin}/openapi.json`,
        pickleBrief: pickleBrief(url.origin, { deviceName: dev.name }),
        rolePrompt: rolePrompt({ deviceName: dev.name }),
      },
    }));
    const primaryView = primary ? deviceViews.find((d) => d.id === primary.id) ?? null : null;
    return {
      version: u.SERVER_VERSION,
      now,
      account: { username: this.kvGet<string>("username") ?? null },
      devices: deviceViews,
      device: primaryView
        ? {
            id: primaryView.id,
            name: primaryView.name,
            pairedAt: primaryView.pairedAt,
            lastSeen: primaryView.lastSeen,
            info: primaryView.info,
            online: primaryView.online,
          }
        : null,
      phone: primaryView?.phone ?? null,
      paused: { owner: this.ownerPaused(), phone: primaryView?.phone?.paused ?? false },
      requests,
      logs,
      ai,
      agent: {
        mcpUrl: `${url.origin}/mcp/${token}`,
        token,
        restBase: `${url.origin}/api/v1/tools`,
        openapi: `${url.origin}/openapi.json`,
        pickleBrief: pickleBrief(url.origin, { multiPhone: devices.length > 1 }),
        rolePrompt: rolePrompt({ multiPhone: devices.length > 1 }),
      },
      push: { subscriptions: subs.map((s) => ({ endpoint: s.endpoint, ua: s.ua, created: s.created })) },
      ntfy: { topic: this.kvGet<string>("ntfyTopic") ?? null, server: this.env.NTFY_SERVER || "https://ntfy.sh" },
      apkUrl: `${url.origin}/mano.apk`,
      playUrl: this.env.PLAY_URL ?? "",
    };
  }
}
