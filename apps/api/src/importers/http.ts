/**
 * HTTP to Plaid and Stripe goes through a fetch-like function, so tests swap in fakes that
 * answer with fixture JSON shaped like the real APIs. Nothing here logs request bodies or
 * headers, which carry secrets.
 */
import type { Config } from "../config.js";

export interface FetchInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface FetchResponse {
  status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>;

/** Thrown for any provider failure. `message` is safe to store and show (secrets redacted). */
export class ProviderError extends Error {
  constructor(
    public provider: "plaid" | "stripe",
    public status: number,
    public code: string,
    message: string,
  ) {
    super(redactSecrets(message));
  }
}

/** Remove anything that looks like a Stripe key or a Plaid token from a message. */
export function redactSecrets(message: string): string {
  return message
    .replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9*]+/g, "$1_$2_[redacted]")
    .replace(/\b(access|public|link)-(sandbox|development|production)-[A-Za-z0-9-]+/g, "$1-$2-[redacted]");
}

// The fetch each app instance uses, keyed by its config object. Tests register a fake for the
// config they build the app with; nothing else ever sets one.
const overrides = new WeakMap<Config, FetchLike>();

export function setProviderFetch(config: Config, fetchImpl: FetchLike): void {
  overrides.set(config, fetchImpl);
}

const noNetwork: FetchLike = async (url) => {
  throw new Error(`network is disabled in tests (tried ${new URL(url).host})`);
};

export function providerFetch(config: Config): FetchLike {
  const override = overrides.get(config);
  if (override) return override;
  if (config.NODE_ENV === "test") return noNetwork;
  return (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
}
