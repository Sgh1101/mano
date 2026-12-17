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
  /**
   * Where /mano.apk sends people when no APK is bundled with the deployment (server/public/mano.apk).
   * Only used if the link answers: a private repository's release does not.
   */
  APK_URL?: string;
  /** Google Play listing; when set, the pairing and download pages offer it first. */
  PLAY_URL?: string;
  /** Extra browser origins allowed to call /mcp and /api/v1 (comma separated, "*" = any). */
  ALLOWED_ORIGINS?: string;
  /** ntfy server for optional push notifications (default https://ntfy.sh). */
  NTFY_SERVER?: string;
}
