import { createHash, randomBytes } from 'node:crypto'
import { ImError } from './errors.ts'

const grantLifetime = 30_000
const random = () => randomBytes(32).toString('base64url')
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
export const panelDenied = () => new ImError(403, 'approval_required')
export interface PanelProof { origin: string }

function validOrigin(value: string | undefined): string | undefined {
  if (!value) return
  try {
    const parsed = new URL(value)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === value) return value
  } catch { /* Invalid origin. */ }
}

/** Process-local single-use grant authority scoped to verified same-origin host panel sessions. */
export class PanelApproval {
  #grants = new Map<string, { session: string; binding: string; expiry: number }>()
  constructor(private readonly now: () => number, _digest?: string) {}

  session(auth?: PanelProof) {
    const origin = validOrigin(auth?.origin)
    if (!origin) throw panelDenied()
    return sha256(`panel:${origin}`)
  }

  active(session: string) {
    return /^[\da-f]{64}$/i.test(session)
  }

  issue(session: string, binding: string) {
    if (!this.active(session)) throw panelDenied()
    for (const [key, grant] of this.#grants) if (grant.expiry <= this.now()) this.#grants.delete(key)
    if (this.#grants.size >= 2048) throw panelDenied()
    const grant = random()
    this.#grants.set(sha256(grant), { session, binding, expiry: this.now() + grantLifetime })
    return { grant }
  }

  validate(session: string, token: string | undefined, binding: string) {
    const key = token && sha256(token), grant = key && this.#grants.get(key)
    if (!key || !grant || grant.session !== session || grant.expiry <= this.now() || grant.binding !== binding) throw new ImError(403, 'approval_invalid')
    return key
  }

  consume(session: string, token: string | undefined, binding: string) {
    this.#grants.delete(this.validate(session, token, binding))
  }
}
