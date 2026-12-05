import type { Hub } from "./hub";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  ASSETS: Fetcher;
  /** Console password (secret). Set by the Deploy button or `wrangler secret put SETUP_PASSWORD`. */
  SETUP_PASSWORD?: string;
  /** Download link for the Android app shown on the pairing page. */
  APK_URL?: string;
  /** Extra browser origins allowed to call /mcp and /api/v1 (comma separated, "*" = any). */
  ALLOWED_ORIGINS?: string;
  /** ntfy server for optional push notifications (default https://ntfy.sh). */
  NTFY_SERVER?: string;
}
