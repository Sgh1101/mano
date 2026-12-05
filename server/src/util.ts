// Small helpers shared by the Worker and the Durable Object.

export const SERVER_VERSION = "0.1.0";

const enc = new TextEncoder();

export function utf8(s: string): Uint8Array {
  return enc.encode(s);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return base64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

/** Cryptographically random URL-safe token. 32 bytes = 256 bits. */
export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Short random id for requests shown to people (approval ids etc). */
export function shortId(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const raw = crypto.getRandomValues(new Uint8Array(8));
  let s = "";
  for (const b of raw) s += alphabet[b % alphabet.length];
  return s;
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function hashToken(token: string): Promise<string> {
  return b64url(await sha256(token));
}

/** Constant-time comparison of two strings (compares their SHA-256 digests). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.get("Authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.get("Cookie");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Trim untrusted strings (text read off the phone screen, device names…) before storing them. */
export function clip(v: unknown, max = 200): string {
  if (v === null || v === undefined) return "";
  const s = String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- accounts

/** Every secret an account hands out starts with its 16-character account id, so the router can find the account. */
export const ACCT_LEN = 16;
const ACCT_RE = /^[A-Za-z0-9_-]{16}$/;

export function acctOf(secret: string | null | undefined): string | null {
  if (!secret || secret.length < ACCT_LEN + 16) return null;
  const a = secret.slice(0, ACCT_LEN);
  return ACCT_RE.test(a) ? a : null;
}

export function isAcct(a: string | null | undefined): a is string {
  return !!a && ACCT_RE.test(a);
}

/** Usernames: 3–20 lowercase letters, digits or underscores. */
export function normalizeUsername(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return /^[a-z0-9_]{3,20}$/.test(s) ? s : null;
}

export async function acctFromUsername(username: string): Promise<string> {
  return b64url(await sha256("mano-account:" + username)).slice(0, ACCT_LEN);
}

export interface PasswordRecord {
  salt: string;
  hash: string;
  iter: number;
}

const PBKDF2_ITER = 100_000; // the Workers runtime caps PBKDF2 at 100k iterations

async function pbkdf2(password: string, salt: Uint8Array, iter: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return b64url(new Uint8Array(bits));
}

export async function hashPassword(password: string): Promise<PasswordRecord> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64url(salt), hash: await pbkdf2(password, salt, PBKDF2_ITER), iter: PBKDF2_ITER };
}

export async function checkPassword(password: string, rec: PasswordRecord): Promise<boolean> {
  return safeEqual(await pbkdf2(password, b64urlDecode(rec.salt), rec.iter), rec.hash);
}
