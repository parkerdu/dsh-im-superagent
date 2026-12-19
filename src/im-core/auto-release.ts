import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ArchiveStore } from './archive-store.ts'
import type { PanelProof } from './approval.ts'
import type { OutboundGate } from './outbound-gate.ts'
import { ImError } from './errors.ts'

const schema = z.object({
  globalEnabled: z.boolean(), whitelist: z.array(z.string()), blacklist: z.array(z.string()),
})
type ReleasePolicy = z.infer<typeof schema>
export type ReleaseChange = { globalEnabled: boolean } | { resume: true } |
  { id: string; rule: 'whitelist' | 'blacklist' | 'inherit' | 'off' }
const configured = (policy: ReleasePolicy) => policy.globalEnabled || policy.whitelist.length > 0
function decision(policy: ReleasePolicy) {
  const denied = new Set(policy.blacklist), allowed = new Set(policy.whitelist)
  return (id: string) => !denied.has(id) && (allowed.has(id) || policy.globalEnabled)
}

/** Persist preferences per account. Only a confirmed panel can arm them for this process. */
export class AutoRelease {
  private readonly sessions = new Map<string, { session: string; since: number }>()
  constructor(private readonly store: ArchiveStore, private readonly gate: OutboundGate) {
    this.revoke()
  }
  mode(): 'normal' | 'drill' {
    const setting = this.store.one<{ value: string }>("SELECT value FROM im_settings WHERE key='mode'")
    return !setting || setting.value === 'normal' ? 'normal' : 'drill'
  }
  setMode(mode: 'normal' | 'drill') {
    return this.store.atomic(() => {
      if (mode === 'drill') this.revoke()
      this.store.run("INSERT OR REPLACE INTO im_settings VALUES('mode',?)", mode)
      return { mode }
    })
  }
  private revoke(emergency = false) {
    this.sessions.clear()
    if (emergency) this.store.run("INSERT OR REPLACE INTO im_settings VALUES('release-stopped','true')")
    this.store.run('DELETE FROM im_eligible')
    this.store.run('DELETE FROM im_release')
  }
  private stopped() {
    return !!this.store.one("SELECT 1 FROM im_settings WHERE key='release-stopped'")
  }
  stop() {
    // A stop also covers accounts with no current grants and survives edits to the last rule.
    try { return { revoked: this.list().length } }
    finally { this.revoke(true) }
  }
  private policy(profile: string): ReleasePolicy {
    const row = this.store.one<{ value: string }>('SELECT value FROM im_settings WHERE key=?', 'release:' + profile)
    if (!row) return { globalEnabled: false, whitelist: [], blacklist: [] }
    const policy = schema.parse(JSON.parse(row.value))
    const denied = new Set(policy.blacklist)
    return { ...policy, whitelist: policy.whitelist.filter(id => !denied.has(id)) }
  }
  private authority(profile: string) {
    const active = this.sessions.get(profile)
    if (active && !this.stopped() && this.mode() === 'normal' && this.gate.approval.active(active.session)) return active
  }
  settings() {
    const profile = this.store.profile() ?? ''
    const releasePolicy = this.policy(profile)
    return { releasePolicy, releasePaused: this.stopped() || (configured(releasePolicy) && !this.authority(profile)), releases: this.list() }
  }
  list() {
    const profile = this.store.profile() ?? ''
    const active = this.authority(profile)
    if (!active) return []
    const allows = decision(this.policy(profile))
    return this.store.rows<{ id: string; since: number }>(`SELECT c.id,COALESCE(r.since,?) AS since
      FROM dt_conversation c LEFT JOIN im_release r USING(profile,id)
      WHERE c.profile=? AND NOT EXISTS (SELECT 1 FROM im_block b
        WHERE b.profile=c.profile AND b.id=c.id AND b.reason!='restored')`, active.since, profile).filter(row => allows(row.id))
  }
  set(profile: string, id: string, enabled: boolean, confirmed: boolean, auth?: PanelProof) {
    return { enabled, ...this.change(profile, { id, rule: enabled ? 'whitelist' : 'off' }, confirmed, auth) }
  }
  change(profile: string, change: ReleaseChange, confirmed: boolean, auth?: PanelProof) {
    this.store.requireProfile(profile)
    const policy = this.policy(profile)
    const active = this.authority(profile)
    const paused = this.stopped() || (configured(policy) && !active)
    let authorize: boolean
    if ('id' in change) {
      const { id, rule } = change
      this.store.conversation(profile, id)
      const deny = rule === 'blacklist' || (rule === 'off' && (policy.globalEnabled || policy.blacklist.includes(id)))
      policy.blacklist = policy.blacklist.filter(item => item !== id)
      policy.whitelist = policy.whitelist.filter(item => item !== id)
      if (deny) policy.blacklist.push(id)
      if (rule === 'whitelist') policy.whitelist.push(id)
      authorize = decision(policy)(id)
      if (authorize && this.store.blocked(profile, id)) throw new ImError(409, 'conflict')
    } else if ('globalEnabled' in change) {
      policy.globalEnabled = change.globalEnabled
      authorize = change.globalEnabled
    } else {
      if (!paused) throw new ImError(409, 'conflict')
      authorize = true
    }
    let next = active
    if (authorize) {
      if (confirmed !== true) throw new ImError(409, 'confirmation_required')
      const session = this.gate.approval.session(auth)
      this.gate.assertNormal()
      this.store.readyAccount(profile)
      if (paused && !('resume' in change)) throw new ImError(409, 'conflict')
      if (!active || !('id' in change)) next = { session, since: this.store.now() }
    }
    this.store.atomic(() => {
      this.store.run('INSERT OR REPLACE INTO im_settings VALUES(?,?)', 'release:' + profile, JSON.stringify(policy))
      if ('resume' in change) this.store.run("DELETE FROM im_settings WHERE key='release-stopped'")
      // Rotate affected stamps even when a rule is immediately reversed during review.
      if ('id' in change) {
        this.store.run('DELETE FROM im_release WHERE profile=? AND id=?', profile, change.id)
        if (authorize) this.stamp(profile, change.id, this.store.now())
      } else {
        this.store.run('DELETE FROM im_release WHERE profile=? AND id NOT IN (SELECT value FROM json_each(?))',
          profile, JSON.stringify(policy.whitelist))
      }
    })
    if (next && configured(policy)) this.sessions.set(profile, next)
    else this.sessions.delete(profile)
    return this.settings()
  }
  private stamp(profile: string, id: string, since: number) {
    this.store.run('INSERT OR IGNORE INTO im_release VALUES(?,?,?,?)', profile, id, randomUUID(), since)
  }
  /** Stamp only a new live intake. Backfill, corrections, retries and pre-existing drafts have no usable stamp. */
  admit(profile: string, conversation: string, draft: string, at: number) {
    const active = this.authority(profile)
    if (!active || !decision(this.policy(profile))(conversation) || this.store.blocked(profile, conversation)) return
    this.stamp(profile, conversation, active.since)
    this.store.run(`INSERT INTO im_eligible SELECT ?,epoch FROM im_release WHERE profile=? AND id=? AND since<=?`,
      draft, profile, conversation, at)
  }
  take(profile: string, id: string, draft: string) {
    const row = this.store.one<{ epoch: string }>(`SELECT epoch FROM im_eligible JOIN im_release USING(epoch)
      WHERE profile=? AND id=? AND draft=?`, profile, id, draft)
    this.store.run('DELETE FROM im_eligible WHERE draft=?', draft)
    if (!row) return
    const session = this.authority(profile)?.session
    if (!session) return
    const active = () => this.authority(profile)?.session === session && decision(this.policy(profile))(id) &&
      !this.store.blocked(profile, id) && !!this.store.one('SELECT 1 FROM im_release WHERE epoch=?', row.epoch)
    if (active()) return { session, active }
  }
}
