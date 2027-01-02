/**
 * Webhook delivery for standing alerts: one HTTPS URL per API key, each POST
 * HMAC-signed. The server makes outbound requests to caller-chosen URLs, so
 * every target is checked against private and internal address ranges (on
 * set and again on every send, against DNS rebinding) and redirects are not
 * followed. A failed delivery is retried a few times; failures are logged
 * with the host only, since the path of a webhook URL is often its secret.
 */
import type Database from "better-sqlite3";
import { createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { assertLiveOwner } from "../billing/keyData.js";
import { ToolError } from "../core/errors.js";
import { log } from "../logger.js";

const MAX_PER_HOUR = 30;
const TIMEOUT_MS = 5_000;
const MAX_ATTEMPTS = 3;
/** Pauses before the second and the third attempt. */
const RETRY_PAUSES_MS = [2_000, 10_000];

export type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
const defaultLookup: Lookup = (host) => dnsLookup(host, { all: true });

export type Sleep = (ms: number) => Promise<void>;
/** unref: a pending retry must not keep the process from exiting. */
const defaultSleep: Sleep = (ms) => new Promise((resolve) => void setTimeout(resolve, ms).unref());

// Separate IPv4 and IPv6 lists: in a shared BlockList an IPv6 rule such as ::ffff:0:0/96 also matches every IPv4 address.
const privateV4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) {
  privateV4.addSubnet(net, prefix, "ipv4");
}
const privateV6 = new BlockList();
for (const [net, prefix] of [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0", 96], // IPv4-mapped
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], // NAT64
  ["2002::", 16], ["2001::", 32], // 6to4, Teredo
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], // ULA, link-local, site-local, multicast
] as const) {
  privateV6.addSubnet(net, prefix, "ipv6");
}

/** Internal ranges, and IPv6 forms that carry an IPv4 address inside. Anything that is not an IP counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return privateV4.check(ip, "ipv4");
  return family !== 6 || privateV6.check(ip, "ipv6");
}

/** Throws unless `url` is https and every address it resolves to is public. */
export async function assertPublicHttpsUrl(url: string, lookup: Lookup = defaultLookup): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError("bad_webhook_url", "Not a valid URL.");
  }
  if (parsed.protocol !== "https:") throw new ToolError("bad_webhook_url", "Webhook URLs must use https.");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host);
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new ToolError("bad_webhook_url", "Webhook URLs must resolve to public addresses only.");
  }
}

export class WebhookStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhooks (
        subject    TEXT PRIMARY KEY,
        url        TEXT NOT NULL,
        secret     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  /** Set the key's URL with a fresh signing secret, returned to show once. */
  set(subject: string, url: string, now = Date.now()): string {
    assertLiveOwner(this.db, subject);
    const secret = randomBytes(32).toString("hex");
    this.db
      .prepare(
        `INSERT INTO webhooks (subject, url, secret, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(subject) DO UPDATE SET url = excluded.url, secret = excluded.secret, created_at = excluded.created_at`,
      )
      .run(subject, url, secret, now);
    return secret;
  }

  get(subject: string): { url: string; secret: string } | undefined {
    return this.db.prepare(`SELECT url, secret FROM webhooks WHERE subject = ?`).get(subject) as
      | { url: string; secret: string }
      | undefined;
  }

  delete(subject: string): boolean {
    return this.db.prepare(`DELETE FROM webhooks WHERE subject = ?`).run(subject).changes > 0;
  }
}

export class WebhookSender {
  private readonly sentAt = new Map<string, number[]>();

  constructor(
    private readonly store: WebhookStore,
    private readonly lookup: Lookup = defaultLookup,
    private readonly sleep: Sleep = defaultSleep,
  ) {}

  async set(subject: string, url: string): Promise<string> {
    await assertPublicHttpsUrl(url, this.lookup);
    return this.store.set(subject, url);
  }

  delete(subject: string): boolean {
    return this.store.delete(subject);
  }

  /**
   * POST a fired alert to the key's webhook, signed, within the hourly cap
   * (which counts events, not attempts). Resolves after the last attempt and
   * never rejects, so the alert loop calls it without waiting.
   */
  async notify(subject: string, payload: Record<string, unknown>, now = Date.now()): Promise<boolean> {
    try {
      if (!this.store.get(subject)) return false;
      const recent = (this.sentAt.get(subject) ?? []).filter((t) => now - t < 3_600_000);
      if (recent.length >= MAX_PER_HOUR) return false;
      this.sentAt.set(subject, [...recent, now]);
      const body = JSON.stringify(payload);
      for (let attempt = 1; ; attempt++) {
        const hook = this.store.get(subject); // may have been changed or deleted during a pause
        if (!hook) return false;
        const failure = await this.post(hook, body);
        if (!failure) return true;
        const meta = { host: new URL(hook.url).hostname, code: failure.code, attempt };
        log.warn("webhook attempt failed", meta);
        if (!failure.retry || attempt === MAX_ATTEMPTS) {
          log.warn("webhook delivery gave up", meta);
          return false;
        }
        await this.sleep(RETRY_PAUSES_MS[attempt - 1]);
      }
    } catch (err) {
      log.warn("webhook delivery failed", { code: errorCode(err) });
      return false;
    }
  }

  /** One attempt: undefined when delivered. */
  private async post(hook: { url: string; secret: string }, body: string): Promise<{ code: number | string; retry: boolean } | undefined> {
    try {
      await assertPublicHttpsUrl(hook.url, this.lookup); // DNS may have changed since it was set
      const signature = `sha256=${createHmac("sha256", hook.secret).update(body).digest("hex")}`;
      const res = await fetch(hook.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hypersignal-signature": signature },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      void res.body?.cancel().catch(() => {}); // cleanup only: it must not turn a delivery into a retry
      if (res.ok) return undefined;
      return { code: res.status, retry: res.status >= 500 || res.status === 408 || res.status === 429 };
    } catch (err) {
      // A refused address stays refused; DNS, network and timeout errors may pass.
      return { code: errorCode(err), retry: !(err instanceof ToolError) };
    }
  }
}

/** A short code for the log. Never the message: fetch errors can quote the full URL. */
function errorCode(err: unknown): string {
  const e = err as { code?: unknown; name?: string; cause?: { code?: unknown } };
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" ? code : (e?.name ?? "error");
}
