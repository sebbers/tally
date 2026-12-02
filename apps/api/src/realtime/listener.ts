/**
 * Track G: one dedicated LISTEN connection per api process (not per socket, and not from the
 * pool, which would hand it back and lose the LISTEN).
 *
 * If the connection drops (Postgres restart, failover, pg_terminate_backend), it reconnects
 * with capped, jittered exponential backoff and calls `onConnect` again. NOTIFYs sent while
 * it was down are lost, so `onConnect` after a drop tells every socket to resync. A periodic
 * `select 1` catches a half-open connection that TCP alone wouldn't notice for a long time.
 */
import pg from "pg";

export interface ListenerOptions {
  url: string;
  channel: string;
  onNotify: (payload: string) => void;
  /** `reconnected` is false the first time. */
  onConnect: (reconnected: boolean) => void;
  log: (msg: string, err?: unknown) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  healthEveryMs?: number;
}

export class PgListener {
  private client: pg.Client | null = null;
  private stopped = false;
  private attempt = 0;
  private everConnected = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private connecting: Promise<void> | null = null;

  constructor(private readonly opts: ListenerOptions) {}

  get connected() {
    return this.client !== null;
  }

  /** Resolves after the first attempt, whether or not it worked; retries keep going after. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
    this.healthTimer = setInterval(() => void this.healthCheck(), this.opts.healthEveryMs ?? 30_000);
    this.healthTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    await this.connecting?.catch(() => undefined);
    const c = this.client;
    this.client = null;
    await c?.end().catch(() => undefined);
  }

  private connect(): Promise<void> {
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.opts.url,
      application_name: "tally-live",
      keepAlive: true,
      query_timeout: 10_000,
    });
    let dropped = false;
    const onDrop = (err?: unknown) => {
      if (dropped) return;
      dropped = true;
      if (this.client === client) this.client = null;
      client.removeAllListeners("notification");
      void client.end().catch(() => undefined);
      if (!this.stopped) {
        this.opts.log("realtime listener lost its connection; reconnecting", err);
        this.scheduleRetry();
      }
    };
    client.on("error", onDrop);
    client.on("end", () => onDrop());
    client.on("notification", (msg) => {
      if (msg.channel === this.opts.channel && msg.payload) this.opts.onNotify(msg.payload);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${this.opts.channel}`);
    } catch (err) {
      onDrop(err);
      return;
    }
    if (this.stopped || dropped) {
      await client.end().catch(() => undefined);
      return;
    }
    this.client = client;
    this.attempt = 0;
    const reconnected = this.everConnected;
    this.everConnected = true;
    this.opts.onConnect(reconnected);
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    const min = this.opts.minBackoffMs ?? 250;
    const max = this.opts.maxBackoffMs ?? 10_000;
    const base = Math.min(max, min * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref();
  }

  private async healthCheck() {
    const c = this.client;
    if (!c) return;
    try {
      await c.query("select 1");
    } catch (err) {
      // The error/end handlers usually fire first; this covers a query that just times out.
      c.emit("error", err);
    }
  }
}
