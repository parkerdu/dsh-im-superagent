import { PanelApproval, panelDenied } from './approval.ts'
import { ImError } from './errors.ts'
import { normalizeOutbound } from './text.ts'

export type GateDecision = { ok: boolean; issues: string[] }
export type Policy = (text: string) => boolean
const urlPattern = /https?:\/\/[^\s<>"'`()[\]，。！？；、]+/gi

/** Only server-side evidence is eligible. Never trust a model's own citations or a client allowlist. */
export function sourceUrls(text: string) {
  return (text.match(urlPattern) ?? []).map(link => link.replace(/[.,;!?]+$/, ''))
}

function safeLink(raw: string) {
  if (!/^https?:\/\//i.test(raw) || /[\s\\\u0000-\u001f]/u.test(raw)) return false
  try {
    const url = new URL(raw)
    return !url.username && !url.password && !!url.hostname
  } catch { return false }
}

/** Checks outbound evidence and the current mode before any bound grant can be spent. */
export class OutboundGate {
  readonly approval: PanelApproval
  constructor(private readonly mode: () => 'normal' | 'drill', now = Date.now, digest?: string,
    private readonly policy: Policy = () => true, private readonly timeoutMs = 1500) {
    this.approval = new PanelApproval(now, digest)
  }

  verifyContent(raw: string, evidence: readonly string[], anchored = true): GateDecision {
    const issues: string[] = []
    const started = performance.now()
    try {
      const text = normalizeOutbound(raw)
      if (!anchored) issues.push('invalid_anchor')
      if (!text.trim() || text.length > 24_000 || text.includes('\0')) issues.push('invalid_text')
      if (/!\s*\[|<\s*(?:img|image|picture|svg)\b/i.test(text)) issues.push('inline_image')
      if (/<\s*a\b|\]\s*\[|^\s*\[[^\]\n]+\]:|(?:javascript|data|file|vbscript):|(?<!:)\/\//im.test(text)) issues.push('unsafe_link')
      for (const match of text.matchAll(/([a-z][a-z+.-]*):\/\//gi)) {
        if (!/^https?$/i.test(match[1]!)) issues.push('unsafe_link')
      }
      const allowed = new Set(evidence)
      for (const url of sourceUrls(text)) if (!safeLink(url) || !allowed.has(url)) issues.push('unverified_url')
      for (const match of text.matchAll(/\]\s*\(([^)]*)(?:\)|$)/g)) {
        const url = match[1]!.trim()
        if (!match[0].endsWith(')') || !safeLink(url) || !allowed.has(url)) issues.push('unsafe_link')
      }
      if (this.policy(text) !== true || performance.now() - started >= this.timeoutMs) issues.push('policy_unavailable')
    } catch { issues.push('policy_unavailable') }
    return { ok: !issues.length, issues: [...new Set(issues)] }
  }

  assertNormal() {
    if (this.mode() !== 'normal') throw new ImError(409, 'drill')
  }
  issueGrant(session: string, binding: string) {
    this.assertNormal()
    if (!this.approval.active(session)) throw panelDenied()
    return this.approval.issue(session, binding)
  }
  authorizeAndConsume(session: string, token: string | undefined, binding: string) {
    this.assertNormal()
    if (!this.approval.active(session)) throw panelDenied()
    this.approval.consume(session, token, binding)
  }
}
