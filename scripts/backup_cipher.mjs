// File format v1: magic + 16-byte scrypt salt + 12-byte GCM nonce + ciphertext + 16-byte tag.
// The private caller publishes output only after authentication and subsequent SQLite checks.
import {createCipheriv, createDecipheriv, randomBytes, scryptSync} from "node:crypto";
import {open} from "node:fs/promises";
import {readSync} from "node:fs";

const magic = Buffer.from("HUIHUI-ENC-1\n");
const headerSize = magic.length + 28;
const tagSize = 16;
const maxPayload = 32 * 1024 ** 3;
async function transform(mode, source, target) {
  if (!["encrypt", "decrypt"].includes(mode)) throw new Error();
  // stdin is a private pipe from the parent process. No secret is passed in argv or environment.
  const chunks = [];
  const chunk = Buffer.alloc(4097);
  let total = 0;
  for (let n; (n = readSync(0, chunk, 0, chunk.length)) > 0;) {
    total += n;
    if (total > 4096) throw new Error();
    chunks.push(Buffer.from(chunk.subarray(0,n)));
  }
  const password = Buffer.concat(chunks);
  chunk.fill(0);
  for (const part of chunks) part.fill(0);
  const input = await open(source,"r");
  let output;
  try {
    const {size} = await input.stat();
    const encrypt = mode === "encrypt";
    const payload = encrypt ? size : size-headerSize-tagSize;
    if (!password.length || payload <= 0 || payload > maxPayload) throw new Error();
    const header = encrypt ? Buffer.concat([magic, randomBytes(16), randomBytes(12)]) : Buffer.alloc(headerSize);
    if (!encrypt && ((await input.read(header,0,headerSize,0)).bytesRead !== headerSize || !header.subarray(0,magic.length).equals(magic))) throw new Error();
    const key = scryptSync(password, header.subarray(magic.length,magic.length+16),32,{N:131072,r:8,p:1,maxmem:256*1024**2});
    password.fill(0);
    const cipher = (encrypt ? createCipheriv : createDecipheriv)("aes-256-gcm",key,header.subarray(-12),{authTagLength:tagSize});
    key.fill(0);
    cipher.setAAD(header);
    if (!encrypt) {
      const tag = Buffer.alloc(tagSize);
      if ((await input.read(tag,0,tagSize,size-tagSize)).bytesRead !== tagSize) throw new Error();
      cipher.setAuthTag(tag);
    }
    output = await open(target,"wx",0o600);
    if (encrypt) await output.writeFile(header);
    const start = encrypt ? 0 : headerSize;
    for await (const bytes of input.createReadStream({start,end:start+payload-1,autoClose:false})) {
      await output.writeFile(cipher.update(bytes));
    }
    await output.writeFile(cipher.final());
    if (encrypt) await output.writeFile(cipher.getAuthTag());
    await output.sync();
  } finally {
    password.fill(0);
    await output?.close();
    await input.close();
  }
}
try { await transform(...process.argv.slice(2)); } catch { process.exitCode = 1; }
