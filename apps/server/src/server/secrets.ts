// Seals a repeater admin password for its one trip from the web request, through Redis, to the
// replica that holds the edge's socket. Redis never sees it in the clear, and a sealed password
// opens only for the command it was sealed for. Nothing sealed that way is stored.
//
// Secrets that must be kept (an MQTT broker's password) are sealed with a second key derived
// from the first, and bound to the row they belong to.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export type SealKey = Buffer & { readonly __sealKey: unique symbol };

/** Derives the relay key from the server's auth secret (BETTER_AUTH_SECRET). */
export function sealKeyFrom(secret: string): SealKey {
  return Buffer.from(hkdfSync("sha256", secret, "atalaya", "repeater-credential-relay/v1", 32)) as SealKey;
}

export function seal(key: SealKey, plaintext: string, commandId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(commandId));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Throws if the sealed text was tampered with or belongs to another command. */
export function unseal(key: SealKey, sealed: string, commandId: string): string {
  const raw = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(commandId));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/** The key for secrets kept in the database: separate from the relay key, derived from it. */
function storeKeyOf(key: SealKey): SealKey {
  return Buffer.from(hkdfSync("sha256", key, "atalaya", "stored-secret/v1", 32)) as SealKey;
}

/** Seals a secret to keep in the database, bound to `binding` (such as `mqtt-broker:<id>`). */
export function sealStored(key: SealKey, plaintext: string, binding: string): string {
  return seal(storeKeyOf(key), plaintext, binding);
}

/** Opens a kept secret. Throws if it was tampered with, or moved to another row. */
export function unsealStored(key: SealKey, sealed: string, binding: string): string {
  return unseal(storeKeyOf(key), sealed, binding);
}
