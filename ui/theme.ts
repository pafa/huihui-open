// The registry delegates CSS composition to cn. Keep its semantic slots, states and
// native controls while emitting only this site's stylesheet classes for them.
export const hooks = {
  attach: "attach",
  send: "send",
  composerFooter: "composer-foot",
  photoLimit: "photo-limit",
  passwordField: "password-field",
  primary: "guest-primary",
  followSend: "study-primary",
  insights: "rv-insights",
} as const

const local = new Set<string>(Object.values(hooks))

export function cn(...values: Array<string | undefined>) {
  const tokens = values.filter(Boolean).join(" ").split(/\s+/)
  return tokens.filter(token => local.has(token)).join(" ") || undefined
}
