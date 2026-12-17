import { setTimeout, clearTimeout } from 'node:timers'
import type { BrainMemoryPort } from '../brain/memory-port.ts'
import { checkRules, scopes, type ReviewScope } from './review-policy.ts'
import { PanelApproval, panelDenied } from './approval.ts'
import { ImError } from './errors.ts'
import { normalizeOutbound } from './text.ts'

export type GateDecision = { ok: boolean; issues: string[] }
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
  constructor(private readonly mode: () => 'normal' | 'drill', private readonly memory: BrainMemoryPort,
    now = Date.now, digest?: string, private readonly timeoutMs = 1500) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid review timeout')
    this.approval = new PanelApproval(now, digest)
  }

  /** Read every applicable layer through the async port, independently of the draft model. */
  async review(text: string, scope: ReviewScope): Promise<GateDecision> {
    const started = performance.now()
    const denied = (issue: string) => ({ ok: false, issues: [issue] })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), this.timeoutMs) })
      const reads = scopes(this.memory, scope).map(key => this.memory.listRules(key, scope.profile))
      const layers = await Promise.race([Promise.all(reads), deadline])
      if (!layers) return denied('policy_timeout')
      const ok = checkRules(layers.flat(), scope, normalizeOutbound(text))
      if (performance.now() - started >= this.timeoutMs) return denied('policy_timeout')
      return ok ? { ok, issues: [] } : denied('rule_violation')
    } catch { return denied('policy_unavailable') }
    finally { clearTimeout(timer) }
  }

  /** Re-read the committed snapshot synchronously at the claim boundary, after any async review. */
  verifyContent(raw: string, evidence: readonly string[], scope: ReviewScope, anchored = true): GateDecision {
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
      const rules = scopes(this.memory, scope).flatMap(key => this.memory.state(key, scope.profile).rules)
      if (!checkRules(rules, scope, text)) issues.push('rule_violation')
      if (performance.now() - started >= this.timeoutMs) issues.push('policy_timeout')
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
