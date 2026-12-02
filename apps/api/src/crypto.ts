/**
 * Secrets at rest (C10): Plaid access tokens and Stripe keys.
 *
 * AES-256-GCM with the 32-byte ENCRYPTION_KEY, a fresh random 12-byte IV per secret and the
 * 16-byte auth tag stored alongside. The blob is `version (1) | iv (12) | tag (16) | ciphertext`.
 * Additional authenticated data binds a blob to the connection it belongs to (org, provider,
 * external id), so a blob copied onto another row fails to decrypt.
 *
 * Routes only ever encrypt. Decryption happens inside the importers, right before a provider
 * call, and the plaintext is never logged or returned.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER = 1 + IV_BYTES + TAG_BYTES;

export class SecretError extends Error {}

function keyBytes(keyBase64: string): Buffer {
  const key = Buffer.from(keyBase64, "base64");
  if (key.length !== 32) throw new SecretError("ENCRYPTION_KEY must be 32 bytes");
  return key;
}

/** The associated data for a connection's secret. */
export const secretAad = (orgId: string, provider: string, externalId: string) =>
  `tally:connection:${orgId}:${provider}:${externalId}`;

export function encryptSecret(keyBase64: string, plaintext: string, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(keyBase64), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

/** Throws SecretError if the blob was altered, or the key or associated data differ. */
export function decryptSecret(keyBase64: string, blob: Buffer, aad: string): string {
  if (blob.length <= HEADER || blob[0] !== VERSION) throw new SecretError("unreadable secret");
  const iv = blob.subarray(1, 1 + IV_BYTES);
  const tag = blob.subarray(1 + IV_BYTES, HEADER);
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(keyBase64), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(blob.subarray(HEADER)), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretError("secret failed authentication");
  }
}
