// Wrangler provides a precompiled Wasm module. Load that exact package asset for Node tests.
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";

const path = fileURLToPath(import.meta.resolve("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"));
export default await WebAssembly.compile(await readFile(path));
