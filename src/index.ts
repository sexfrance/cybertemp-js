// Official JavaScript / TypeScript SDK for CyberTemp.
// Mirrors the Go + Rust SDK API surface so docs and examples stay aligned.
//
//   import { CybertempClient } from "cybertemp";
//   const client = new CybertempClient("tk_...");
//   const inbox = await client.createInbox();
//   const otp = await client.waitForOTP(inbox.id, { timeoutMs: 30_000 });

const DEFAULT_API_BASE = "https://api.cybertemp.xyz";

// ────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────

export interface Inbox {
  /** Email address — also acts as the inbox identifier in API calls. */
  id: string;
  /** Same as `id`; kept for parity with Go SDK. */
  address: string;
}

export interface Message {
  id: string;
  from: string;
  subject: string;
  /** Plain-text body. May be empty if only HTML was sent. */
  body?: string;
  /** HTML body, when available. */
  html?: string;
  /** ISO 8601 timestamp. */
  receivedAt: string;
}

export interface CreateInboxOptions {
  username?: string;
  domain?: string;
}

export interface WaitOptions {
  timeoutMs?: number;
  /** Custom filter — return only messages where this predicate is true. */
  filter?: (m: Message) => boolean;
}

// ────────────────────────────────────────────────────────────────────
// Errors
// ────────────────────────────────────────────────────────────────────

/** Base class — every error from the SDK extends this. */
export class CybertempError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CybertempError";
  }
}

/** Raw HTTP error from the API. */
export class APIError extends CybertempError {
  constructor(
    public status: number,
    public bodyText: string,
    message?: string,
  ) {
    super(message || `CyberTemp API error ${status}: ${bodyText.slice(0, 200)}`);
    this.name = "APIError";
  }
}

/** Free-tier / Eco user hit a Pro-gated endpoint. */
export class UpgradeRequiredError extends CybertempError {
  constructor(
    public requiredTier: string,
    public upgradeUrl: string | null,
    public reason?: string,
  ) {
    super(
      reason ||
        `This endpoint requires the ${requiredTier} plan. Upgrade: ${upgradeUrl ?? "https://cybertemp.xyz/pricing"}`,
    );
    this.name = "UpgradeRequiredError";
  }
}

/** Plan rate limit exceeded. retryAfterMs is how long to back off. */
export class RateLimitError extends CybertempError {
  constructor(
    public retryAfterMs: number,
    public bodyText: string,
  ) {
    super(
      `CyberTemp rate limit hit. Retry after ${Math.round(retryAfterMs / 1000)}s.`,
    );
    this.name = "RateLimitError";
  }
}

// ────────────────────────────────────────────────────────────────────
// Client
// ────────────────────────────────────────────────────────────────────

export interface ClientOptions {
  apiKey: string;
  /** Override the API base URL (defaults to https://api.cybertemp.xyz). */
  baseUrl?: string;
  /** Custom fetch (e.g. for tests, undici, polyfilled environments). */
  fetch?: typeof fetch;
  /** Per-request timeout in ms. Defaults to 30000. */
  timeoutMs?: number;
}

export class CybertempClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(apiKeyOrOpts: string | ClientOptions) {
    const opts: ClientOptions =
      typeof apiKeyOrOpts === "string"
        ? { apiKey: apiKeyOrOpts }
        : apiKeyOrOpts;
    if (!opts.apiKey) throw new CybertempError("apiKey is required");
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl || DEFAULT_API_BASE).replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    if (!this.fetchImpl) {
      throw new CybertempError(
        "global fetch is not available — install undici or pass `fetch` in options. Requires Node 18+.",
      );
    }
  }

  // ───────────── Public API ─────────────

  /** Allocate a new disposable inbox. Caller may pass a domain/username. */
  async createInbox(opts: CreateInboxOptions = {}): Promise<Inbox> {
    let domain = opts.domain;
    if (!domain) {
      try {
        const data = await this.request<{ domains?: string[] }>("GET", "/getDomains");
        domain = data.domains?.[0] || "cybertemp.xyz";
      } catch {
        domain = "cybertemp.xyz";
      }
    }
    const username = opts.username || randomLocalPart();
    const address = `${username}@${domain}`;
    // Warm the inbox with a single read so it's on record server-side.
    await this.readMessages(address, 1, 0).catch(() => []);
    return { id: address, address };
  }

  /** Inboxes owned by this API key. */
  async listInboxes(): Promise<Inbox[]> {
    const data = await this.request<{ inboxes?: Array<{ address: string }> }>(
      "GET",
      "/user/inboxes",
    );
    return (data.inboxes ?? []).map((i) => ({ id: i.address, address: i.address }));
  }

  /** Read up to `limit` messages from the inbox, most recent first. */
  async readMessages(
    inboxIdOrAddress: string,
    limit = 25,
    offset = 0,
  ): Promise<Message[]> {
    const params = new URLSearchParams({
      email: inboxIdOrAddress,
      limit: String(limit),
      offset: String(offset),
    });
    const data = await this.request<{ messages?: Message[] }>(
      "GET",
      `/getMail?${params.toString()}`,
    );
    return data.messages ?? [];
  }

  /** Polls until a matching message lands or timeout elapses. */
  async waitForMessage(
    inboxIdOrAddress: string,
    opts: WaitOptions = {},
  ): Promise<Message> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    let pollInterval = 1500;
    while (Date.now() < deadline) {
      const messages = await this.readMessages(inboxIdOrAddress, 5, 0);
      const match = opts.filter ? messages.find(opts.filter) : messages[0];
      if (match) return match;
      // Capped exponential backoff: 1.5s → 2s → 2.5s, max 4s.
      pollInterval = Math.min(pollInterval + 500, 4000);
      await sleep(Math.min(pollInterval, Math.max(0, deadline - Date.now())));
    }
    throw new CybertempError(
      `waitForMessage timed out after ${timeoutMs}ms for ${inboxIdOrAddress}`,
    );
  }

  /**
   * Wait for an incoming email and extract a 4–8 digit OTP code from
   * the body. Pro plan and above. Returns the digits as a string.
   */
  async waitForOTP(
    inboxIdOrAddress: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<string> {
    const msg = await this.waitForMessage(inboxIdOrAddress, {
      timeoutMs: opts.timeoutMs ?? 30_000,
    });
    const haystack = [msg.body, msg.html, msg.subject].filter(Boolean).join("\n");
    const m = haystack.match(/(?<![\d])(\d{4,8})(?![\d])/);
    if (!m) {
      throw new CybertempError(
        `No 4-8 digit OTP found in message ${msg.id} (subject: ${msg.subject})`,
      );
    }
    return m[1];
  }

  /** Free a slot against your plan limit. */
  async deleteInbox(inboxIdOrAddress: string): Promise<void> {
    await this.request("DELETE", "/user/inboxes", {
      body: JSON.stringify({ inbox_address: inboxIdOrAddress }),
      headers: { "Content-Type": "application/json" },
    });
  }

  // ───────────── Internals ─────────────

  private async request<T = unknown>(
    method: string,
    path: string,
    init: { body?: BodyInit; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "X-API-KEY": this.apiKey,
          Accept: "application/json",
          ...init.headers,
        },
        body: init.body,
        signal: ctrl.signal,
      });
    } catch (e: any) {
      if (e?.name === "AbortError") {
        throw new CybertempError(`Request timed out after ${this.timeoutMs}ms`);
      }
      throw new CybertempError(e?.message || "fetch failed");
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    if (res.ok) {
      return text ? (JSON.parse(text) as T) : ({} as T);
    }

    // Specific error shapes the API returns — surface them as typed errors
    // so callers can react with errors.isUpgradeRequired() / .isRateLimited().
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }

    if (res.status === 402 || parsed?.code === "UPGRADE_REQUIRED") {
      throw new UpgradeRequiredError(
        parsed?.required_tier || parsed?.requiredTier || "PRO",
        parsed?.upgrade_url || parsed?.upgradeUrl || null,
        parsed?.message || parsed?.error,
      );
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get("Retry-After");
      const retryAfterMs = retryAfter
        ? parseInt(retryAfter, 10) * 1000
        : 60_000;
      throw new RateLimitError(retryAfterMs, text);
    }
    throw new APIError(res.status, text, parsed?.message || parsed?.error);
  }
}

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────

function randomLocalPart(len = 10): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Convenience factory matching `cybertemp.New("tk_...")` from the Go SDK. */
export function createClient(apiKeyOrOpts: string | ClientOptions): CybertempClient {
  return new CybertempClient(apiKeyOrOpts);
}

/** Default export — `import cybertemp from "cybertemp"`. */
export default { CybertempClient, createClient };
