/**
 * Connecting accounts: store the provider secret encrypted (C10) and audit it (C8).
 * The plaintext secret lives only in this request's memory; it is never stored, logged or
 * returned.
 */
import { audit } from "../audit.js";
import type { Config } from "../config.js";
import { encryptSecret, secretAad } from "../crypto.js";
import type { Database } from "../db/database.js";
import { getConnection, upsertBankAccounts, upsertConnection, type ConnectionView } from "../db/queries/connections.js";
import { HttpError } from "../http.js";
import { ProviderError, providerFetch } from "./http.js";
import { plaidClientFor, toBankAccount } from "./plaid.js";
import { checkStripeKey, StripeClient } from "./stripe.js";
import { plaidNotConfigured } from "./sync.js";

/** A provider failure while connecting: the user's input was refused (400) or the provider failed (502). */
function connectError(err: unknown): never {
  if (err instanceof ProviderError) {
    if (err.status >= 400 && err.status < 500) {
      throw new HttpError(400, `${err.provider}_rejected`, err.message, { providerCode: err.code });
    }
    throw new HttpError(502, `${err.provider}_unavailable`, err.message, { providerCode: err.code });
  }
  throw err;
}

export async function createPlaidLinkToken(config: Config, userId: string) {
  const plaid = plaidClientFor(config, providerFetch(config));
  if (!plaid) throw plaidNotConfigured();
  const res = await plaid.linkTokenCreate(userId).catch(connectError);
  return { linkToken: res.link_token, expiration: res.expiration };
}

export async function connectPlaid(
  db: Database,
  config: Config,
  a: { orgId: string; actorId: string; publicToken: string; institutionName: string | null },
): Promise<{ connection: ConnectionView; created: boolean }> {
  const plaid = plaidClientFor(config, providerFetch(config));
  if (!plaid) throw plaidNotConfigured();
  const { access_token, item_id } = await plaid.exchangePublicToken(a.publicToken).catch(connectError);
  const { accounts } = await plaid.accountsGet(access_token).catch(connectError);
  const bankAccounts = (() => {
    try {
      return accounts.map(toBankAccount);
    } catch (err) {
      return connectError(err);
    }
  })();

  return db.transaction().execute(async (tx) => {
    const { id, created } = await upsertConnection(tx, {
      orgId: a.orgId,
      provider: "plaid",
      externalId: item_id,
      displayName: a.institutionName,
      secretEnc: encryptSecret(config.ENCRYPTION_KEY, access_token, secretAad(a.orgId, "plaid", item_id)),
    });
    await upsertBankAccounts(tx, a.orgId, id, bankAccounts);
    await audit(tx, {
      orgId: a.orgId,
      actorId: a.actorId,
      action: created ? "connection.connected" : "connection.reconnected",
      entity: "connection",
      entityId: id,
      after: { provider: "plaid", displayName: a.institutionName, accounts: bankAccounts.length },
    });
    return { connection: (await getConnection(tx, a.orgId, id))!, created };
  });
}

export async function connectStripe(
  db: Database,
  config: Config,
  a: { orgId: string; actorId: string; key: string },
): Promise<{ connection: ConnectionView; created: boolean }> {
  const check = checkStripeKey(a.key);
  if (!check.ok) throw new HttpError(400, check.code, check.message);
  const account = await new StripeClient(a.key, providerFetch(config)).account().catch(connectError);

  return db.transaction().execute(async (tx) => {
    const { id, created } = await upsertConnection(tx, {
      orgId: a.orgId,
      provider: "stripe",
      externalId: account.id,
      displayName: account.displayName?.slice(0, 120) ?? null,
      secretEnc: encryptSecret(config.ENCRYPTION_KEY, a.key, secretAad(a.orgId, "stripe", account.id)),
    });
    await audit(tx, {
      orgId: a.orgId,
      actorId: a.actorId,
      action: created ? "connection.connected" : "connection.reconnected",
      entity: "connection",
      entityId: id,
      after: {
        provider: "stripe",
        displayName: account.displayName,
        keyKind: a.key.startsWith("rk_") ? "restricted" : "secret",
      },
    });
    return { connection: (await getConnection(tx, a.orgId, id))!, created };
  });
}
