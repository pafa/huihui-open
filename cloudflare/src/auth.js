import {Buffer} from "node:buffer";
import {createHash, createHmac, randomBytes, timingSafeEqual} from "node:crypto";
import {isIP} from "node:net";
import {pbkdf2} from "@noble/hashes/pbkdf2";
import {sha256} from "@noble/hashes/sha2";
import {HttpError} from "./http.js";
import {verifyJpeg} from "./jpeg.js";
import {accountName, strip} from "./account-name.js";

export {verifyJpeg};
const SESSION_SECONDS = 7 * 86400;
const stages = new Set(["", "小学", "初中", "高中", "大学", "其他"]);
const now = () => Math.floor(Date.now() / 1000);
const hash = (value) => createHash("sha256").update(value).digest();
const first = (storage, query, ...args) => [...storage.sql.exec(query, ...args)][0];

function ipBucket(ip) {
  if (typeof ip !== "string" || ip.includes("%")) throw new HttpError(403, "暂时无法确认访问来源。");
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) throw new HttpError(403, "暂时无法确认访问来源。");
  const canonical = new URL("http://[" + ip + "]").hostname.slice(1, -1);
  const [left, right] = canonical.split("::");
  const front = left ? left.split(":") : [];
  const back = right ? right.split(":") : [];
  const parts = [...front, ...Array(8 - front.length - back.length).fill("0"), ...back];
  if (parts.slice(0, 5).every(part => part === "0") && parts[5] === "ffff") {
    const hi = parseInt(parts[6], 16), lo = parseInt(parts[7], 16);
    return [hi >>> 8, hi & 255, lo >>> 8, lo & 255].join(".");
  }
  return new URL("http://[" + parts.slice(0, 4).join(":") + "::]").hostname.slice(1, -1) + "/64";
}

function deviceLabel(userAgent) {
  const agent = (userAgent || "").slice(0, 1024);
  const platform = [["iPad","iPad"],["iPhone","iPhone"],["Android","Android"],["Windows","Windows"],
    ["Macintosh","Mac"],["Linux","Linux"]].find(([token]) => agent.includes(token));
  const browser = [["Edg","Edge"],["Firefox/","Firefox"],["FxiOS/","Firefox"],["Chrome/","Chrome"],
    ["CriOS/","Chrome"],["Safari/","Safari"]].find(([token]) => agent.includes(token));
  return [browser?.[1], platform?.[1]].filter(Boolean).join(" · ") || "浏览器";
}

function tokenDigest(token) {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token) ? hash(token) : null;
}

export function readProfile(storage, uid) {
  const row = first(storage, "SELECT display_name,stage,bio,avatar IS NOT NULL AS hasAvatar,version FROM profiles WHERE uid=?", uid);
  return {displayName:row?.display_name || "", stage:row?.stage || "", bio:row?.bio || "",
    hasAvatar:!!row?.hasAvatar, version:row?.version || 0};
}

export function getAvatar(storage, uid) {
  const blob = first(storage, "SELECT avatar FROM profiles WHERE uid=?", uid)?.avatar;
  return blob == null ? null : new Uint8Array(blob);
}

function profileText(value, label, limit, multiline) {
  if (typeof value !== "string") throw new HttpError(400, "请检查" + label + "。");
  const text = strip(value.replaceAll("\r\n", "\n"));
  if ([...text].length > limit || /[\p{Cc}\p{Cs}]/u.test(multiline ? text.replaceAll("\n", "") : text)) {
    throw new HttpError(400, label + "最多 " + limit + " 个字，请检查输入。");
  }
  return text;
}

export async function saveProfile(storage, uid, data, beforeWrite) {
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.keys(data).some(k => !["version", "displayName", "stage", "bio", "avatar"].includes(k))) {
    throw new HttpError(400, "资料中含有无法修改的字段。");
  }
  if (!Number.isSafeInteger(data.version) || data.version < 0) throw new HttpError(400, "请重新打开个人设置。");
  const name = profileText(data.displayName, "显示名称", 32, false);
  const bio = profileText(data.bio, "个人简介", 120, true);
  if (!stages.has(data.stage)) throw new HttpError(400, "请选择列表中的学段。");
  let avatar = null;
  if (data.avatar != null) {
    if (typeof data.avatar !== "string" || data.avatar.length > 90_000) throw new HttpError(413, "头像过大，请重新选图。");
    try { avatar = await verifyJpeg(data.avatar, {maxEdge:256}); }
    catch (error) { throw new HttpError(error.status || 400, "头像图片无法读取，请重新选图。"); }
  }
  return storage.transactionSync(() => {
    // An archive/export can freeze writes while the first avatar initializes its decoder.
    beforeWrite?.();
    storage.sql.exec("INSERT OR IGNORE INTO profiles(uid) VALUES(?)", uid);
    const row = first(storage, "UPDATE profiles SET display_name=?,stage=?,bio=?,version=version+1 WHERE uid=? AND version=? RETURNING version",
      name, data.stage, bio, uid, data.version);
    if (!row) throw new HttpError(409, "资料已在其他页面更新，请重新载入后再修改。");
    if (Object.hasOwn(data, "avatar")) storage.sql.exec("UPDATE profiles SET avatar=? WHERE uid=?", avatar, uid);
    return readProfile(storage, uid);
  });
}

export class Auth {
  constructor(storage) {
    this.storage = storage;
    const sql = storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS login_attempts(id BLOB PRIMARY KEY, account BLOB NOT NULL, source BLOB NOT NULL, stamp INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS login_account ON login_attempts(account,stamp)");
    sql.exec("CREATE INDEX IF NOT EXISTS login_source ON login_attempts(source,stamp)");
    sql.exec("CREATE INDEX IF NOT EXISTS login_time ON login_attempts(stamp)");
  }

  currentUser(token) {
    const digest = tokenDigest(token);
    return digest && first(this.storage, "SELECT a.id,a.username FROM sessions s JOIN accounts a ON a.id=s.uid WHERE s.digest=? AND s.expires>? AND a.enabled=1", digest, now());
  }

  async session(token) {
    const user = this.currentUser(token);
    if (!user) return {userId:null, username:null, configured:!!first(this.storage, "SELECT 1 FROM accounts WHERE enabled=1 LIMIT 1")};
    return {userId:user.id, username:user.username, configured:true, profile:readProfile(this.storage, user.id),
      draftCycle:createHmac("sha256", token).update("huihui/draft-cycle/v1").digest("hex").slice(0, 32)};
  }

  reserve(lookup, ip) {
    const account = hash(lookup), source = hash(ipBucket(ip)), stamp = now(), ticket = randomBytes(16);
    this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      sql.exec("DELETE FROM login_attempts WHERE stamp<=?", stamp - 86400);
      const limits = [
        ["account=? AND stamp>?", [account, stamp - 900], 5],
        ["account=?", [account], 16],
        ["source=? AND stamp>?", [source, stamp - 900], 24],
        ["stamp>?", [stamp - 60], 120]
      ];
      for (const [condition, args, limit] of limits) {
        if (first(this.storage, "SELECT 1 FROM login_attempts WHERE " + condition + " LIMIT 1 OFFSET ?", ...args, limit - 1)) {
          throw new HttpError(429, "尝试次数较多，请稍后再登录。");
        }
      }
      sql.exec("INSERT INTO login_attempts(id,account,source,stamp) VALUES(?,?,?,?)", ticket, account, source, stamp);
    });
    return ticket;
  }

  async login(username, password, clientIP, oldToken, userAgent) {
    const lookup = accountName(username);
    const ticket = this.reserve(lookup, clientIP);
    const denied = () => new HttpError(401, "账号或密码不正确，或账号已停用。");
    if (!lookup || typeof password !== "string" || !password || [...password].length > 1024 || /\p{Cs}/u.test(password)) throw denied();
    const row = first(this.storage, "SELECT id,salt,digest FROM accounts WHERE lookup=? AND enabled=1", lookup);
    const salt = row ? new Uint8Array(row.salt) : new Uint8Array(16);
    const expected = row ? new Uint8Array(row.digest) : new Uint8Array(32);
    const input = Buffer.from(password, "utf8");
    let matches;
    try {
      const derived = pbkdf2(sha256, input, salt, {c:600000, dkLen:32});
      try { matches = expected.length === derived.length && timingSafeEqual(derived, expected); }
      finally { derived.fill(0); }
    } finally { input.fill(0); }
    if (!matches || !row) throw denied();
    const token = randomBytes(32).toString("base64url");
    const previous = tokenDigest(oldToken);
    this.storage.transactionSync(() => {
      const sql = this.storage.sql, stamp = now();
      sql.exec("DELETE FROM sessions WHERE expires<=?", stamp);
      const saved = first(this.storage, "INSERT INTO sessions(digest,uid,expires) SELECT ?,id,? FROM accounts WHERE id=? AND enabled=1 AND salt=? AND digest=? RETURNING uid",
        hash(token), stamp + SESSION_SECONDS, row.id, row.salt, row.digest);
      if (!saved) throw denied();
      sql.exec("INSERT INTO session_devices(digest,label) VALUES(?,?)", hash(token), deviceLabel(userAgent));
      if (previous) sql.exec("DELETE FROM sessions WHERE digest=?", previous);
      sql.exec("DELETE FROM login_attempts WHERE id=?", ticket);
    });
    return {token, session:await this.session(token)};
  }

  devices(uid, token, revoke = null) {
    const digest = tokenDigest(token);
    if (this.currentUser(token)?.id !== uid) throw new HttpError(401, "请先登录。");
    const rows = this.storage.sql.exec(`SELECT s.digest,s.expires,d.label FROM sessions s
      LEFT JOIN session_devices d ON s.digest=d.digest WHERE s.uid=? AND s.expires>? ORDER BY s.expires DESC,s.digest`, uid, now()).toArray();
    return rows.map(row => {
      const bytes = Buffer.from(row.digest);
      const id = createHmac("sha256", bytes).update("huihui/device/v1").digest("hex").slice(0, 32);
      const current = bytes.equals(digest);
      if (revoke === id) {
        if (current) throw new HttpError(409, "请在侧栏退出当前设备。");
        this.storage.sql.exec("DELETE FROM sessions WHERE uid=? AND digest=?", uid, row.digest);
      }
      return {id, label:row.label || "设备信息未知", expires:row.expires, current};
    });
  }

  async logout(token) {
    const digest = tokenDigest(token);
    if (digest) this.storage.sql.exec("DELETE FROM sessions WHERE digest=?", digest);
  }
}
