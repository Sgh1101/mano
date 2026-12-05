import type { Hub } from "./hub";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  ASSETS: Fetcher;
  GATE: DurableObjectNamespace<import("./gate").Gate>;
  /** Optional invite code (secret): when set, signing up needs it. `wrangler secret put SIGNUP_CODE` */
  SIGNUP_CODE?: string;
  /** Shown on the privacy policy and terms pages: who runs this server and how to reach them. */
  OPERATOR_NAME?: string;
  CONTACT_EMAIL?: string;
  /** Download link for the Android app shown on the pairing page. */
  APK_URL?: string;
  /** Extra browser origins allowed to call /mcp and /api/v1 (comma separated, "*" = any). */
  ALLOWED_ORIGINS?: string;
  /** ntfy server for optional push notifications (default https://ntfy.sh). */
  NTFY_SERVER?: string;
}
