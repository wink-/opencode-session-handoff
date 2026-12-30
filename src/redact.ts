// Secret redaction for handoffs. Each pattern replaces what it matches with a kind name; the original
// text is dropped, and nothing here ever returns it.

export type RedactionKind =
  | "private-key"
  | "aws-secret-key"
  | "url-credential"
  | "labelled-secret"
  | "bearer-token"
  | "github-token"
  | "github-fine-grained-token"
  | "api-key"
  | "jwt"
  | "aws-access-key"
  | "slack-token"
  | "google-api-key"
  | "npm-token"
  | "huggingface-token"
  | "stripe-key"
  | "gitlab-token"
  | "tailscale-key"
  | "google-client-secret"
  | "cookie"
  | "query-secret"
  | "secret-key"
  | "webhook-url"
  | "basic-auth-flag"

export type RedactionCounts = Partial<Record<RedactionKind, number>>

export interface Redaction {
  text: string
  counts: RedactionCounts
  total: number
}

interface Rule {
  kind: RedactionKind
  pattern: RegExp
  replacement: string | ((match: RegExpExecArray | RegExpMatchArray) => string)
}

// Order matters: a key block goes whole before anything looks inside it, and a labelled value before the
// word that labels it could be taken for something else.
const RULES: Rule[] = [
  { kind: "private-key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: "[redacted:private-key]" },
  { kind: "private-key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,4096}/g, replacement: "[redacted:private-key]" },
  { kind: "cookie", pattern: /\b((?:Set-)?Cookie\s*:\s*)(?!\s*\[redacted:)[^\n]+/gi, replacement: "$1[redacted:cookie]" },
  { kind: "labelled-secret", pattern: /\b(server\s+password)(\s+)([^\s"']{12,})/gi, replacement: "$1$2[redacted:labelled-secret]" },
  {
    // A label before a colon, or an assignment: the value runs to the end of the line, quoted or not. A value that
    // says there is nothing to hide ("none", "not set") is left alone.
    kind: "labelled-secret",
    // A label directly after `?` or `&` is a query parameter, which the query rule judges by its value length.
    pattern: /((?<![?&])(?:\b(?:[A-Za-z0-9]+_)*(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|signing[_-]?key|encryption[_-]?key|license[_-]?key|ssh[_-]?key|password|passwd|pwd|secret|token)\b)\s*["']?\s*[:=]\s*)(?!\s*(?:none|n\/a|na|unknown|pending|tbd|not (?:set|used|recorded|present|needed))\b)(?!\s*\[redacted:[a-z-]+\])(?:"[^"\n]*"|'[^'\n]*'|[^\n]+)/gi,
    replacement: "$1[redacted:labelled-secret]",
  },
  {
    // The same words inside a sentence ("the db password is ..."): only a token that looks like a secret, eight
    // characters or more with a digit or a capital, or sixteen or more. So prose survives: "the secret is that ...",
    // "pwd is the project root", "the server password is printed once".
    kind: "labelled-secret",
    pattern: /((?:\b(?:[A-Za-z0-9]+_)*(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|signing[_-]?key|encryption[_-]?key|license[_-]?key|ssh[_-]?key|password|passwd|secret|token)\b)\s*["']?\s* is \s*)(["']?)(?:(?=[^\s"',;)}\]]*[0-9A-Z])[^\s"',;)}\]]{8,}|[^\s"',;)}\]]{16,})/gi,
    replacement: "$1[redacted:labelled-secret]",
  },
  { kind: "aws-secret-key", pattern: /\b(AWS_SECRET_ACCESS_KEY|AWS_SECRET_KEY|aws_secret_access_key)(["']?\s*[:=>]\s*["']?)[A-Za-z0-9/+=]{30,}(["']?)/gi, replacement: "$1$2[redacted:aws-secret-key]" },
  { kind: "url-credential", pattern: /\b([a-z][a-z0-9+.-]*:\/\/)(?!\[redacted:)[^\s\/@:"']+:[^\s\/@"']+@/gi, replacement: "$1[redacted:url-credential]@" },
  // A query value of twelve characters or more; `?key=name` and `?token=page-2` are parameters, not secrets.
  { kind: "query-secret", pattern: /([?&](?:sig|signature|token|key|secret|password|access_token|client_secret|api[_-]?key|apikey|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)=)(?!\[redacted:)([^&#\s"']{12,})/gi, replacement: "$1[redacted:query-secret]" },
  { kind: "bearer-token", pattern: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9\-._~+/=]{12,}/g, replacement: "$1 [redacted:bearer-token]" },
  { kind: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[redacted:github-token]" },
  { kind: "github-token", pattern: /\bgh[A-Za-z0-9]{36,}\b/g, replacement: "[redacted:github-token]" },
  { kind: "github-fine-grained-token", pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replacement: "[redacted:github-fine-grained-token]" },
  { kind: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{10,}\b/g, replacement: "[redacted:gitlab-token]" },
  { kind: "tailscale-key", pattern: /\btskey-[A-Za-z0-9_-]{8,}\b/g, replacement: "[redacted:tailscale-key]" },
  { kind: "google-client-secret", pattern: /\bGOCSPX-[A-Za-z0-9_-]{10,}\b/g, replacement: "[redacted:google-client-secret]" },
  { kind: "secret-key", pattern: /\bdjango-insecure-[A-Za-z0-9_-]{8,}\b/g, replacement: "[redacted:secret-key]" },
  { kind: "api-key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, replacement: "[redacted:api-key]" },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: "[redacted:jwt]" },
  { kind: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: "[redacted:aws-access-key]" },
  { kind: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[redacted:slack-token]" },
  { kind: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: "[redacted:google-api-key]" },
  { kind: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{16,}\b/g, replacement: "[redacted:npm-token]" },
  { kind: "huggingface-token", pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, replacement: "[redacted:huggingface-token]" },
  { kind: "stripe-key", pattern: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g, replacement: "[redacted:stripe-key]" },
  // A webhook address is a credential in a URL path: whoever has it can post as the integration.
  { kind: "webhook-url", pattern: /https?:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/gi, replacement: "[redacted:webhook-url]" },
  { kind: "webhook-url", pattern: /https?:\/\/(?:[a-z0-9-]+\.)*discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/gi, replacement: "[redacted:webhook-url]" },
  // `curl -u user:password` or `--user=user:password`: the pair is one argument, so no label rule sees it.
  { kind: "basic-auth-flag", pattern: /(\s(?:--user|-u)(?:\s+|=)(["']?))(?!\[redacted:)[^\s"'@:]+:[^\s"']+/g, replacement: "$1[redacted:basic-auth-flag]" },
 ]

/** True when the text still holds something a rule would match, so a placeholder cannot be re-expanded. */
export function looksLikeSecret(text: string): boolean {
  return RULES.some((rule) => {
    rule.pattern.lastIndex = 0
    return rule.pattern.test(text)
  })
}

export function redact(text: string): Redaction {
  const counts: RedactionCounts = {}
  let output = text
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0
    let found = 0
    output = output.replace(rule.pattern, (...args: unknown[]) => {
      found += 1
      return typeof rule.replacement === "function"
        ? (rule.replacement as (match: unknown[]) => string)(args)
        : (rule.replacement as string).replace(/\$(\d+)/g, (_, index: string) => String(args[Number(index)] ?? ""))
    })
    if (found > 0) counts[rule.kind] = (counts[rule.kind] ?? 0) + found
  }
  return { text: output, counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0) }
}

/** One line for a tool result, naming kinds and counts only. */
export function describeRedaction(counts: RedactionCounts): string {
  const kinds = Object.keys(counts) as RedactionKind[]
  if (kinds.length === 0) return "no secret found"
  return `redacted ${kinds.map((kind) => `${counts[kind]} ${kind}`).join(", ")}`
}
