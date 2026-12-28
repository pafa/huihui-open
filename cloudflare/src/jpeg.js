import {Buffer} from "node:buffer";
import createDecoder from "@jsquash/jpeg/codec/dec/mozjpeg_dec.js";
import {initEmscriptenModule} from "@jsquash/jpeg/utils.js";
import decoderModule from "#jpeg-wasm";
import {HttpError} from "./http.js";

const prefix = "data:image/jpeg;base64,";
const maxBytes = 1_100_000;
const invalid = () => new HttpError(400, "题图可能已损坏，请重新拍摄或选择图片。");
let decoder;

function openDecoder() {
  const state = {warned:false};
  // libjpeg recovers from some damaged scans. Treat any diagnostic raised while
  // decoding as invalid, just like djpeg -strict, without logging image metadata.
  return initEmscriptenModule(createDecoder, decoderModule, {
    print:() => {}, printErr:() => { state.warned = true; }
  }).then(codec => ({state, codec}));
}

// Check the entire marker stream before allocating decoder buffers. JPEG allows
// stuffed 0xff bytes and restart markers inside each baseline or progressive scan.
function frameSize(bytes, maxEdge) {
  if (bytes[0] !== 255 || bytes[1] !== 216) throw invalid();
  let offset = 2, width = 0, height = 0, scanning = false, scans = 0;
  const components = new Set(), seen = new Set();
  while (offset < bytes.length) {
    if (scanning) {
      offset = bytes.indexOf(255, offset);
      if (offset < 0) throw invalid();
    }
    if (bytes[offset++] !== 255) throw invalid();
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (scanning && (marker === 0 || (marker >= 208 && marker <= 215))) continue;
    scanning = false;
    if (marker === 217) {
      if (!scans || seen.size !== components.size || offset !== bytes.length) throw invalid();
      return {width, height};
    }
    if (marker == null || marker === 0 || marker === 216 || (marker >= 208 && marker <= 215)) throw invalid();
    const length = bytes[offset] * 256 + bytes[offset + 1];
    if (!Number.isInteger(length) || length < 2 || offset + length > bytes.length) throw invalid();
    if (marker >= 192 && marker <= 194) {
      if (width || length < 11) throw invalid();
      height = bytes[offset + 3] * 256 + bytes[offset + 4];
      width = bytes[offset + 5] * 256 + bytes[offset + 6];
      const count = bytes[offset + 7];
      if (!width || !height || ![1, 3, 4].includes(count) || length !== 8 + count * 3 || bytes[offset + 2] !== 8) throw invalid();
      if (width > maxEdge || height > maxEdge || width * height > 8_000_000) {
        throw new HttpError(413, "图片分辨率过高，请裁切到题目范围后再试。");
      }
      for (let i = 0; i < count; i++) {
        const id = bytes[offset + 8 + i * 3], sampling = bytes[offset + 9 + i * 3];
        if (components.has(id) || (sampling >>> 4) < 1 || (sampling >>> 4) > 4 || !(sampling & 15) || (sampling & 15) > 4) throw invalid();
        components.add(id);
      }
    }
    if (marker === 218) {
      const count = bytes[offset + 2];
      if (!width || !count || count > components.size || length !== 6 + count * 2 || ++scans > 256) throw invalid();
      const inScan = new Set();
      for (let i = 0; i < count; i++) {
        const id = bytes[offset + 3 + i * 2];
        if (!components.has(id) || inScan.has(id)) throw invalid();
        inScan.add(id);
        seen.add(id);
      }
      scanning = true;
    }
    offset += length;
  }
  throw invalid();
}

export async function verifyJpeg(url, {maxEdge = 4096} = {}) {
  if (typeof url !== "string" || !url.startsWith(prefix)) throw new HttpError(400, "请上传 JPEG 格式的题目图片。");
  const encoded = url.slice(prefix.length);
  if (encoded.length > 4 * Math.ceil(maxBytes / 3)) throw new HttpError(413, "题图过大，请裁剪后再上传。");
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalid();
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > maxBytes) throw new HttpError(413, "题图过大，请裁剪后再上传。");
  const {width, height} = frameSize(bytes, maxEdge);
  let active;
  try {
    decoder ??= openDecoder();
    active = await decoder;
  } catch {
    decoder = undefined;
    throw new HttpError(503, "图片解码暂时不可用，请稍后重试。");
  }
  // Decode and inspect the warning flag synchronously in one isolate turn.
  active.state.warned = false;
  try {
    const image = active.codec.decode(bytes, false);
    if (active.state.warned || image?.width !== width || image.height !== height || image.data.length !== width * height * 4) throw invalid();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) decoder = undefined;
    throw invalid();
  }
  return bytes;
}
