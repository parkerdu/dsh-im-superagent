import { ArchiveStore } from './archive-store.ts'
import type { Account } from './types.ts'
import type { Incoming } from './adapter.ts'
import { setTimeout as delay } from 'node:timers/promises'
import type { PreviewScheduler } from './preview-scheduler.ts'
const OVERLAP = 120_000
const HISTORY_SLICE = 6 * 60 * 60_000

/** Waits for all streams before replaying overlapping windows and advancing checkpoints. */
export class StreamSupervisor {
  private listening?: Promise<void>
  constructor(private readonly store: ArchiveStore, private readonly previews: PreviewScheduler,
    private readonly ingest: (account: Account, item: Incoming, live: boolean) => boolean,
    private readonly bindAccount: (account?: string) => void, private readonly reconnectMs: number, private readonly catchupRetryMs: number) {}

  idle() { return this.listening }
  status() { return this.store.statusValue }
  async checkLogin(): Promise<boolean> {
    if (!this.store.adapter) return false
    try {
      const { account, loggedIn } = await this.store.adapter.account()
      if (this.store.lifetime.signal.aborted) return false
      const previous = this.store.statusValue.account
      const changed = account?.profile !== previous?.profile || (account && this.store.identity.self(account)) !== (previous && this.store.identity.self(previous))
        || loggedIn !== this.store.statusValue.loggedIn
      if (changed) this.previews.invalidateAccountReads()
      if (account) this.store.atomic(() => {
        this.store.run('INSERT INTO dt_profile(profile, account) VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET account = excluded.account',
          account.profile, JSON.stringify(account))
        this.store.run('INSERT INTO dt_active VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET profile = excluded.profile', account.profile)
        this.store.reclassifyDisplay(account)
      })
      const accountChanged = account && this.store.statusValue.account?.profile !== account.profile
      const lastEvent = accountChanged ? this.store.one<{ lastEvent: number | null }>('SELECT lastEvent FROM dt_profile WHERE profile = ?', account.profile)?.lastEvent
        : this.store.statusValue.lastEventAt
      const hydrated = account ? this.store.hydrateAccount(account) : undefined
      this.store.statusValue = { account: hydrated ?? (previous && this.store.identity.withoutIdentity(previous)), loggedIn,
        connectionState: loggedIn ? 'reconnecting' : 'disconnected', lastEventAt: lastEvent ?? undefined,
        ...(!accountChanged ? { directoryState: this.store.statusValue.directoryState } : {}),
        ...(loggedIn ? { historyIncomplete: true,
          ...(!accountChanged && this.store.statusValue.reason === 'catchup_failed' ? { reason: 'catchup_failed' as const } : {}) } : { reason: 'signed_out' }) }
      this.bindAccount(this.store.profile())
      return loggedIn
    } catch {
      this.previews.invalidateAccountReads()
      const account = this.store.statusValue.account
      this.store.statusValue = { ...this.store.statusValue, account: account && this.store.identity.withoutIdentity(account),
        loggedIn: false, connectionState: 'disconnected', reason: 'cli_unavailable' }
      return false
    }
  }

  refresh() {
    if (!this.store.lifetime.signal.aborted && this.store.adapter) {
      if (this.store.statusValue.loggedIn) this.store.statusValue = { ...this.store.statusValue, connectionState: 'reconnecting' }
      this.previews.invalidateAccountReads()
      this.store.watcher?.abort()
    }
    return this.status()
  }
  listen(checked: boolean) {
    if (!this.store.adapter || this.store.lifetime.signal.aborted) return
    this.listening = this.watch(checked).catch(this.store.report)
  }
  private async watch(checked: boolean) {
    const signal = this.store.lifetime.signal
    while (!signal.aborted) {
      const attempt = this.store.watcher = new AbortController()
      const local = AbortSignal.any([signal, attempt.signal])
      const loggedIn = checked ? this.store.statusValue.loggedIn : await this.checkLogin()
      checked = false
      const account = this.store.statusValue.account
      if (loggedIn && account && !local.aborted) await this.connect(account, attempt, local)
      if (signal.aborted) break
      await delay(this.reconnectMs, undefined, { signal }).catch(() => {})
    }
  }
  private async connect(account: Account, attempt: AbortController, signal: AbortSignal) {
    const adapter = this.store.adapter!
    const start = this.store.now()
    this.store.run('UPDATE dt_profile SET catchupStart = COALESCE(catchupStart, ?) WHERE profile = ?', start, account.profile)
    const saved = this.store.one<{ checkpoint: number | null; catchupStart: number }>(
      'SELECT checkpoint, catchupStart FROM dt_profile WHERE profile = ?', account.profile)!
    const from = Math.max(0, (saved.checkpoint ?? saved.catchupStart) - OVERLAP)
    let readyCompletedAt = start
    let liveBoundary = 0
    let caughtUp = false
    let fullyReady: () => void = () => {}
    const both = new Promise<void>(resolve => { fullyReady = resolve })
    const lost = () => {
      if (signal.aborted) return
      this.previews.invalidateAccountReads()
      attempt.abort()
      if (!this.store.lifetime.signal.aborted) this.store.statusValue = { ...this.store.statusValue, connectionState: 'reconnecting', historyIncomplete: true }
    }
    const persist = (item: Incoming, live: boolean) => {
      if (signal.aborted) return
      try {
        if (this.ingest(account, item, live) && live) {
          liveBoundary = Math.max(liveBoundary, Math.min(this.store.now(), item.message.at))
          if (caughtUp) this.advanceCheckpoint(account.profile, liveBoundary)
        }
      } catch (error) { this.store.report(error); lost() }
    }

    const ended = adapter.openStreams(account, signal, {
      ready: () => { readyCompletedAt = Math.max(start, this.store.now()); fullyReady() },
      event: item => persist(item, true), lost,
    }).finally(lost)
    await Promise.race([both, ended])
    if (!signal.aborted) {
      this.store.statusValue = { ...this.store.statusValue, connectionState: 'connected', historyIncomplete: true }
      if (!this.previews.initializedDirectories.has(account.profile)) void this.previews.refreshDirectory(account.profile).catch(() => {})
      this.previews.syncAvatars(account)
    }
    while (!signal.aborted && !caughtUp) {
      try {
        const until = readyCompletedAt
        const skipped = new Map<string, { conversation: string; reason: string }>()
        for (let cursor = from; cursor < until && !signal.aborted;) {
          const end = Math.min(until, cursor + HISTORY_SLICE)
          await adapter.catchUp(account, this.store.targets(account.profile), cursor, end, signal, item => persist(item, false))
          for (const item of adapter.historySkipped ?? []) skipped.set(item.conversation, item)
          cursor = end
        }
        if (signal.aborted) break
        this.advanceCheckpoint(account.profile, Math.max(until, liveBoundary))
        caughtUp = true
        this.store.statusValue = { ...this.store.statusValue, reason: undefined, historyIncomplete: false, historySkipped: skipped.size ? [...skipped.values()] : undefined }
      } catch {
        if (signal.aborted) break
        this.store.statusValue = { ...this.store.statusValue, reason: 'catchup_failed', historyIncomplete: true }
        await delay(this.catchupRetryMs, undefined, { signal }).catch(() => {})
        readyCompletedAt = Math.max(readyCompletedAt, this.store.now())
      }
    }
    await ended
    if (!this.store.lifetime.signal.aborted) this.store.statusValue = { ...this.store.statusValue, connectionState: 'reconnecting', historyIncomplete: true }
  }

  private advanceCheckpoint(profile: string, boundary: number) {
    this.store.run('UPDATE dt_profile SET checkpoint = MAX(COALESCE(checkpoint, 0), ?), catchupStart = NULL WHERE profile = ?', boundary, profile)
  }

}
