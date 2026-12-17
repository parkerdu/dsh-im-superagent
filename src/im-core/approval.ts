import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { ImError } from './errors.ts'

const sessionSeconds = 8 * 60 * 60
const grantLifetime = 30_000
const random = () => randomBytes(32).toString('base64url')
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
export const panelDenied = () => new ImError(403, 'approval_required')
export interface PanelProof { origin: string; cookie?: string; proof?: string }

/** Process-local authority. The operator supplies a random secret whose digest is installed by the host. */
export class PanelApproval {
  #sessions = new Map<string, { origin: string; proof: string; expiry: number }>()
  #grants = new Map<string, { session: string; binding: string; expiry: number }>()
  constructor(private readonly now: () => number, private readonly digest?: string) {}

  unlock(origin: string, secret: string) {
    if (!this.digest || !/^[\da-f]{64}$/i.test(this.digest) || !/^[\da-f]{64}$/i.test(secret) ||
      !timingSafeEqual(Buffer.from(sha256(secret), 'hex'), Buffer.from(this.digest, 'hex'))) throw panelDenied()
    for (const [key, session] of this.#sessions) if (session.expiry <= this.now()) this.#sessions.delete(key)
    if (this.#sessions.size >= 32) this.#sessions.delete(this.#sessions.keys().next().value!)
    const cookie = random(), proof = random()
    this.#sessions.set(sha256(cookie), { origin, proof: sha256(proof), expiry: this.now() + sessionSeconds * 1000 })
    return { cookie, proof, maxAge: sessionSeconds }
  }

  session(auth?: PanelProof) {
    if (!auth?.cookie || !auth.proof) throw panelDenied()
    const key = sha256(auth.cookie), session = this.#sessions.get(key)
    if (!session || session.expiry <= this.now() || session.origin !== auth.origin ||
      !timingSafeEqual(Buffer.from(session.proof), Buffer.from(sha256(auth.proof)))) throw panelDenied()
    return key
  }

  active(session: string) {
    return (this.#sessions.get(session)?.expiry ?? 0) > this.now()
  }

  issue(session: string, binding: string) {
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
