export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class QueueFull extends HttpError {
  constructor() { super(429, "题目已保存，解题队列暂满，正在等待空位。"); }
}

const csp = "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; form-action 'self'";
export function publicHeaders(initial) {
  const headers = new Headers(initial);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Strict-Transport-Security", "max-age=31536000");
  headers.set("Content-Security-Policy", csp);
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}

export function json(value, status = 200, headers = {}) {
  const result = publicHeaders(headers);
  result.set("Content-Type", "application/json; charset=utf-8");
  result.set("Cache-Control", "private, no-store");
  return new Response(JSON.stringify(value), {status, headers:result});
}

export function failure(error) {
  if (error instanceof QueueFull) return json({error:error.message,code:"queue_full",saved:true}, 429, {"Retry-After":"2"});
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) {
    return json({error:error.message}, error.status);
  }
  return json({error:"服务暂时不可用，请稍后重试。"}, 503);
}

export async function readObject(request, limit = 8 * 1024 * 1024) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "请提交 JSON 格式的数据。");
  }
  if (Number(request.headers.get("content-length") || 0) > limit) throw new HttpError(413, "提交的内容过大。");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "提交内容为空。");
  const decoder = new TextDecoder("utf-8", {fatal:true});
  let size = 0;
  const fragments = [];
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new HttpError(413, "提交的内容过大。");
      }
      fragments.push(decoder.decode(value, {stream:true}));
    }
    fragments.push(decoder.decode());
    const data = JSON.parse(fragments.join(""));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "提交内容无效，请重试。");
  } finally {
    reader.releaseLock();
  }
}

export function toBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
