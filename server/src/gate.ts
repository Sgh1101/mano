// A tiny Durable Object that rate-limits sign-ups per IP address (one instance for the whole deployment).

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

const WINDOW_MS = 24 * 3600_000;
const PER_IP = 5;
const TOTAL = 500;

export class Gate extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS hits (ip TEXT NOT NULL, ts INTEGER NOT NULL)");
  }

  /** Records a sign-up attempt; false when this IP (or everyone together) has done too many today. */
  async allowSignup(ip: string): Promise<boolean> {
    const since = Date.now() - WINDOW_MS;
    this.sql.exec("DELETE FROM hits WHERE ts < ?", since);
    const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hits WHERE ip = ?", ip).one().n;
    const all = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hits").one().n;
    if (mine >= PER_IP || all >= TOTAL) return false;
    this.sql.exec("INSERT INTO hits (ip, ts) VALUES (?, ?)", ip, Date.now());
    return true;
  }
}
