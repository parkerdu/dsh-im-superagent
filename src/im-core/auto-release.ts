import { randomUUID } from 'node:crypto'
import type { ArchiveStore } from './archive-store.ts'
import type { PanelProof } from './approval.ts'
import type { OutboundGate } from './outbound-gate.ts'
import { ImError } from './errors.ts'

/** A release is scoped to the unlocking session. Restart, session expiry and drill revoke authority. */
export class AutoRelease {
  private readonly sessions = new Map<string, string>()
  constructor(private readonly store: ArchiveStore, private readonly gate: OutboundGate) {
    this.stop()
  }
  mode(): 'normal' | 'drill' {
    const setting = this.store.one<{ value: string }>("SELECT value FROM im_settings WHERE key='mode'")
    return !setting || setting.value === 'normal' ? 'normal' : 'drill'
  }
  setMode(mode: 'normal' | 'drill') {
    return this.store.atomic(() => {
      this.store.run("INSERT OR REPLACE INTO im_settings VALUES('mode',?)", mode)
      if (mode === 'drill') this.stop()
      return { mode }
    })
  }
  stop() {
    this.sessions.clear()
    this.store.run('DELETE FROM im_eligible')
    return { revoked: Number(this.store.run('DELETE FROM im_release').changes) }
  }
  list() {
    const profile = this.store.profile() ?? ''
    return this.store.rows<{ id: string; epoch: string; since: number }>('SELECT * FROM im_release WHERE profile=?', profile)
      .filter(row => this.session(row.epoch)).map(({ id, since }) => ({ id, since }))
  }
  set(profile: string, id: string, enabled: boolean, confirmed: boolean, auth?: PanelProof) {
    this.store.requireProfile(profile)
    this.store.conversation(profile, id)
    if (enabled && confirmed !== true) throw new ImError(409, 'confirmation_required')
    const session = enabled ? this.gate.approval.session(auth) : undefined
    if (session) {
      this.gate.assertNormal()
      this.store.readyAccount(profile)
      if (this.store.blocked(profile, id)) throw new ImError(409, 'conflict')
    }
    const old = this.store.one<{ epoch: string }>('SELECT epoch FROM im_release WHERE profile=? AND id=?', profile, id)
    if (old) this.sessions.delete(old.epoch)
    this.store.run('DELETE FROM im_release WHERE profile=? AND id=?', profile, id)
    if (session) {
      const epoch = randomUUID()
      this.store.run('INSERT INTO im_release VALUES(?,?,?,?)', profile, id, epoch, this.store.now())
      this.sessions.set(epoch, session)
    }
    return { enabled }
  }
  /** Stamp only a new live intake. Backfill, corrections, retries and pre-existing drafts have no usable stamp. */
  admit(profile: string, conversation: string, draft: string, at: number) {
    this.store.run(`INSERT INTO im_eligible SELECT ?,epoch FROM im_release WHERE profile=? AND id=? AND since<=?`,
      draft, profile, conversation, at)
  }
  private session(epoch: string) {
    const session = this.sessions.get(epoch)
    if (session && this.gate.approval.active(session)) return session
    this.sessions.delete(epoch)
    this.store.run('DELETE FROM im_release WHERE epoch=?', epoch)
  }
  take(profile: string, id: string, draft: string) {
    const row = this.store.one<{ epoch: string }>(`SELECT epoch FROM im_eligible JOIN im_release USING(epoch)
      WHERE profile=? AND id=? AND draft=?`, profile, id, draft)
    this.store.run('DELETE FROM im_eligible WHERE draft=?', draft)
    const session = row && this.session(row.epoch)
    if (session) return { session, active: () => this.sessions.get(row.epoch) === session &&
      !!this.store.one('SELECT 1 FROM im_release WHERE epoch=?', row.epoch) }
  }
}
