// A copy that leaves the machine holds the whole accounting. With a passphrase in the settings (BACKUP_PASSPHRASE)
// it leaves encrypted: AES-256-GCM with a key made of the passphrase by scrypt. Node's own crypto, nothing to install.
//
// The file:  "SAFARENC1\n" (10 bytes) | salt (16) | nonce (12) | the encrypted bytes | tag (16)
// The tag is what tells a wrong passphrase or a damaged file from a good one: nothing is kept of a file that fails it.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Problem } from "./common.mjs";

const MAGIC = Buffer.from("SAFARENC1\n", "ascii");
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + NONCE_BYTES;
// scrypt with these costs takes a fraction of a second and 64 MB: once per copy, and a guess at the passphrase costs the same.
const SCRYPT = { N: 1 << 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

/** What a passphrase must be before anything is encrypted with it. */
export function assertPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < 12) {
    throw new Problem("BACKUP_PASSPHRASE must be at least 12 characters: the copy that leaves the machine is only as safe as it is.");
  }
}

const keyOf = (passphrase, salt) =>
  new Promise((resolve, reject) => scrypt(Buffer.from(passphrase.normalize("NFKC"), "utf8"), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key))));

/** Whether a file starts the way an encrypted copy does. */
export async function isEncrypted(path) {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(MAGIC.length);
    const { bytesRead } = await file.read(head, 0, MAGIC.length, 0);
    return bytesRead === MAGIC.length && head.equals(MAGIC);
  } finally {
    await file.close();
  }
}

/** Writes `target` as the encrypted form of `source`. A target that is there already is refused. */
export async function encryptFile(source, target, passphrase) {
  assertPassphrase(passphrase);
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", await keyOf(passphrase, salt), nonce);
  const out = createWriteStream(target, { flags: "wx", mode: 0o600 });
  try {
    out.write(Buffer.concat([MAGIC, salt, nonce]));
    await pipeline(createReadStream(source), cipher, out, { end: false });
    await new Promise((resolve, reject) => out.end(cipher.getAuthTag(), (error) => (error ? reject(error) : resolve())));
  } catch (error) {
    out.destroy();
    if (error.code !== "EEXIST") await rm(target, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Writes `target` as what `source` was before it was encrypted. A wrong passphrase, a file that was cut short or
 * changed: a `Problem`, and no target is left behind.
 */
export async function decryptFile(source, target, passphrase) {
  if (typeof passphrase !== "string" || passphrase === "") {
    throw new Problem(`${source} is an encrypted copy: it needs the passphrase it was made with (BACKUP_PASSPHRASE in the settings file, or the variable of the same name).`);
  }
  const size = (await stat(source)).size;
  if (size < HEADER_BYTES + TAG_BYTES || !(await isEncrypted(source))) throw new Problem(`${source} is not an encrypted copy of Trucknote.`);
  const file = await open(source, "r");
  let head;
  let tag;
  try {
    head = Buffer.alloc(HEADER_BYTES);
    await file.read(head, 0, HEADER_BYTES, 0);
    tag = Buffer.alloc(TAG_BYTES);
    await file.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await file.close();
  }
  const salt = head.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
  const nonce = head.subarray(MAGIC.length + SALT_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", await keyOf(passphrase, salt), nonce);
  decipher.setAuthTag(tag);
  try {
    // An empty range cannot be asked of a stream: a copy of nothing is the header and the tag alone.
    if (size === HEADER_BYTES + TAG_BYTES) {
      decipher.final();
      await pipeline(async function* () {}, createWriteStream(target, { flags: "wx", mode: 0o600 }));
    } else {
      await pipeline(createReadStream(source, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }), decipher, createWriteStream(target, { flags: "wx", mode: 0o600 }));
    }
  } catch (error) {
    if (error.code === "EEXIST") throw new Problem(`${target} exists already.`);
    await rm(target, { force: true }).catch(() => {});
    // What GCM says when the tag does not fit: the key (so the passphrase) is wrong, or the bytes are not the ones written.
    if (/unable to authenticate|auth/i.test(String(error.message))) {
      throw new Problem(`${source} could not be decrypted: the passphrase is not the one it was encrypted with, or the file is damaged.`);
    }
    throw error;
  }
}
