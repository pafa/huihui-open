// The Access application and the named reviewer must both match. Student sessions
// have no bearing on this separate read-only administrative surface.
import {HttpError} from "./http.js";

const denied = () => new HttpError(403, "此页面仅供已获授权的运维人员访问。");
const keyCache = new Map();

function decode(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw denied();
  return Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
}

async function accessKeys(issuer, get, now) {
  const entry = keyCache.get(issuer);
  if (entry && entry.until > now) return entry.keys;
  const keys = (async () => {
    const response = await get(issuer + "/cdn-cgi/access/certs", {redirect:"manual", signal:AbortSignal.timeout(4000)});
    if (!response.ok) throw denied();
    const body = await response.json();
    if (!Array.isArray(body.keys) || body.keys.length > 32) throw denied();
    return body.keys.filter(key => key.kty === "RSA" && (!key.alg || key.alg === "RS256") && (!key.use || key.use === "sig"));
  })();
  // Cache the in-flight request too. Short negative caching bounds upstream
  // calls during an outage, while unknown key IDs cannot trigger extra fetches.
  keyCache.set(issuer, {keys, until:now + 300_000});
  try { return await keys; }
  catch (err) { keyCache.set(issuer,{keys, until:now + 5_000}); throw err; }
}

export async function activityReviewer(request, env, get = fetch, now = Date.now()) {
  const issuer = env.HUIHUI_ACCESS_ISSUER;
  const audience = env.HUIHUI_ACCESS_AUD;
  const expected = env.HUIHUI_ACTIVITY_REVIEWER?.trim().toLowerCase();
  if (!/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/.test(issuer || "") ||
      !/^[a-f0-9]{64}$/.test(audience || "") || !expected) throw denied();
  try {
    const token = request.headers.get("Cf-Access-Jwt-Assertion") || "";
    const parts = token.split(".");
    if (token.length > 16_384 || parts.length !== 3) throw denied();
    const json = part => JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(decode(part)));
    const header = json(parts[0]), claims = json(parts[1]);
    const seconds = now / 1000;
    if (header.alg !== "RS256" || header.crit || typeof header.kid !== "string" || !header.kid || header.kid.length > 256 ||
        claims.iss !== issuer || !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(audience) ||
        !Number.isFinite(claims.exp) || claims.exp <= seconds ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > seconds)) ||
        typeof claims.email !== "string" || claims.email.toLowerCase() !== expected) throw denied();
    const keys = await accessKeys(issuer, get, now);
    const candidate = keys.find(key => key.kid === header.kid);
    if (!candidate) throw denied();
    const key = await crypto.subtle.importKey("jwk", candidate,
      {name:"RSASSA-PKCS1-v1_5", hash:"SHA-256"}, false, ["verify"]);
    if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1]))) throw denied();
    return expected;
  } catch { throw denied(); }
}
