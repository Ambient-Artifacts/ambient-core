// Envelope encryption for personal pages.
// - Each user has a random 256-bit data key (DEK).
// - The DEK is stored in Convex wrapped (AES-256-GCM) by the gateway's master
//   key, which never leaves the core servers.
// - Pages are AES-256-GCM encrypted with the DEK; the AAD binds a ciphertext
//   to its user and path, so rows can't be swapped between users or files.
// - A page's path is kept sealed too, and looked up by a keyed hash of it.
// Deleting the wrapped DEK makes all of a user's stored pages unreadable.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";

export interface MasterKey {
  id: string;
  key: Buffer;
}

export function parseMasterKey(id: string, base64: string): MasterKey {
  const key = Buffer.from(base64, "base64");
  if (key.length !== 32) throw new Error("master key must be 32 bytes (base64)");
  return { id, key };
}

function seal(key: Buffer, plaintext: Buffer, aad: string): { iv: string; ciphertext: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString("base64"), ciphertext: body.toString("base64") };
}

function open(key: Buffer, iv: string, ciphertext: string, aad: string): Buffer {
  const body = Buffer.from(ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
}

export function newDataKey(): Buffer {
  return randomBytes(32);
}

export function wrapDataKey(master: MasterKey, uid: string, dek: Buffer): string {
  const { iv, ciphertext } = seal(master.key, dek, `dek:${uid}`);
  return `${iv}.${ciphertext}`;
}

export function unwrapDataKey(master: MasterKey, uid: string, wrapped: string): Buffer {
  const [iv, ciphertext] = wrapped.split(".");
  if (!iv || !ciphertext) throw new Error("malformed wrapped key");
  return open(master.key, iv, ciphertext, `dek:${uid}`);
}

export function encryptPage(dek: Buffer, uid: string, path: string, content: string) {
  return seal(dek, Buffer.from(content, "utf8"), `page:${uid}:${path}`);
}

export function decryptPage(dek: Buffer, uid: string, path: string, iv: string, ciphertext: string): string {
  return open(dek, iv, ciphertext, `page:${uid}:${path}`).toString("utf8");
}

/**
 * What a page's row is looked up by instead of its path: the same for the same person and path,
 * and nothing without the person's key. "~" sorts after every real path (wiki/…, raw/…), so a
 * row whose path is sealed while someone reads the pages in order is read twice, never missed.
 */
export function pathKey(dek: Buffer, uid: string, path: string): string {
  const key = Buffer.from(hkdfSync("sha256", dek, "", "ambient page path", 32));
  return `~${createHmac("sha256", key).update(`${uid}:${path}`, "utf8").digest("base64url")}`;
}

/** A page's path, sealed, with the key its row is looked up by (bound in). */
export function sealPath(dek: Buffer, uid: string, path: string): { key: string; iv: string; ciphertext: string } {
  const key = pathKey(dek, uid, path);
  return { key, ...seal(dek, Buffer.from(path, "utf8"), `path:${uid}:${key}`) };
}

/** The path of a stored row: sealed, or as it is on a row from before. */
export function openPath(dek: Buffer, uid: string, row: { path: string; sealedPath: { iv: string; ciphertext: string } | null }): string {
  return row.sealedPath ? open(dek, row.sealedPath.iv, row.sealedPath.ciphertext, `path:${uid}:${row.path}`).toString("utf8") : row.path;
}

/** A file's bytes sealed with a data key; `scope` and `label` are bound in (who it is, which file). */
export function encryptBytes(dek: Buffer, scope: string, label: string, bytes: Buffer) {
  return seal(dek, bytes, `file:${scope}:${label}`);
}

export function decryptBytes(dek: Buffer, scope: string, label: string, iv: string, ciphertext: string): Buffer {
  return open(dek, iv, ciphertext, `file:${scope}:${label}`);
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
