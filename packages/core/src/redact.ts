const MASK = '[redacted]'

// Order matters: whole blocks first, then known token shapes, then key=value pairs.
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, MASK],
  [/\bfw_[A-Za-z0-9]{16,}/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, MASK],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9+/._~=-]{8,}/gi, `$1 ${MASK}`],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi, `$1${MASK}@`],
  [
    /((?:[A-Za-z0-9]+[_-])*(?:secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)(?:[_-][A-Za-z0-9]+)*["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&|]+)/gi,
    `$1${MASK}`,
  ],
  [/(--?(?:password|token|secret|api-key)\s+)("[^"\n]*"|'[^'\n]*'|[^\s]+)/gi, `$1${MASK}`],
]

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Matches a path written with either slash style, escaped or not, in any case. */
const pathPattern = (path: string) =>
  new RegExp('[\\\\/]*' + path.split(/[\\/]+/).filter(Boolean).map(escape).join('[\\\\/]+') + '(?![\\w-])', 'gi')

export type RedactOptions = { home?: string }

export function redact(text: string, { home }: RedactOptions = {}): string {
  let out = text
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  if (home) {
    out = out.replace(pathPattern(home), '~')
    // Git Bash spells C:\Users\me as /c/Users/me.
    const drive = /^([a-z]):[\\/](.*)$/i.exec(home)
    if (drive) out = out.replace(pathPattern(`${drive[1]}/${drive[2]}`), '~')
  }
  return out
}

const SENSITIVE =
  /(?:^|[\s"'=/\\])(?:\.env(?:\.[\w.-]+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|auth\.json|[\w.-]+\.(?:pem|key|p12|pfx|keystore))(?=$|[\s"';|&)>])/i

/** Output that touches credential material is dropped whole: its values may not look like secrets. */
export const touchesSensitiveFile = (text: string) => SENSITIVE.test(text)
