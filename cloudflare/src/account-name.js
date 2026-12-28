export const strip = value => value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "");

// SQLite contains Python's NFKC/str.casefold lookup keys. Keep exceptional
// scalar mappings identical for both login and operator-created accounts.
export function accountName(value) {
  if (typeof value !== "string") return "";
  const normalized = strip(value.normalize("NFKC"));
  if (!normalized || [...normalized].length > 64 || /[\p{C}\p{Z}]/u.test(normalized.replaceAll(" ", ""))) return "";
  let result = "";
  for (const ch of normalized) {
    if (ch === "\u0131") result += ch;
    else if (ch === "\u1e9e") result += "ss";
    else if (/\p{Script=Cherokee}/u.test(ch)) result += ch.toUpperCase();
    else result += ch.toUpperCase().toLowerCase();
  }
  return result;
}
