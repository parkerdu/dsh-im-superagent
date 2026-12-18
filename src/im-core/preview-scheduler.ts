import { ArchiveStore, conflict } from './archive-store.ts'
import { ImError } from './errors.ts'
import type { Account, Conversation, ChannelStatus } from './types.ts'
import type { Incoming, ChannelAdapter, DirectoryEntry } from './adapter.ts'
import { remotePreviews } from './archive-store.ts'
const UI_RETRY = 60_000
const AVATAR_TTL = 6 * 60 * 60_000
const AVATAR_FORCE_COOLDOWN = 5 * 60_000
interface PreviewRequest { account: Account; entries: DirectoryEntry[]; epoch: number; connection: AbortSignal }

/** Limits concurrent reads and discards results from obsolete account epochs. */
export class PreviewScheduler {
  constructor(private readonly store: ArchiveStore) {}
  private readonly descriptions = new Map<string, { at: number; epoch: number; peerId?: string; task: Promise<void> }>()
  private readonly directories = new Map<string, Promise<{ count: number }>>()
  readonly initializedDirectories = new Set<string>()
  private accountEpoch = 0
  private readonly peerAttempts = new Map<string, number>()
  private readonly previewAttempts = new Map<string, number>()
  private previewRun?: Promise<void>
  private previewInFlight = new Map<string, number>()
  private readonly previewRetries = new Map<string, DirectoryEntry>()
  private previewRetryTimer?: ReturnType<typeof setTimeout>
  private queuedPreviews?: PreviewRequest
  private deferredPreviews?: PreviewRequest
  private readonly displayReads = new Map<string, Promise<{ count: number }>>()
  private readonly avatarSyncs = new Map<string, Promise<void>>()
  invalidateAccountReads() {
    this.accountEpoch++
    this.queuedPreviews = undefined
    this.deferredPreviews = undefined
    this.previewInFlight.clear()
    this.previewRetries.clear()
    this.clearPreviewRetryTimer()
    if (this.store.statusValue.directoryState === 'loading') this.store.statusValue = { ...this.store.statusValue, directoryState: 'failed' }
  }
  describe(account: Account, conversation: Incoming['conversation']) {
    const adapter = this.store.adapter
    if (!adapter?.describe || this.store.lifetime.signal.aborted) return
    const key = JSON.stringify([account.profile, conversation.id])
    const epoch = this.accountEpoch
    const previous = this.descriptions.get(key)
    if (previous?.epoch === epoch && previous.peerId === conversation.peerId && this.store.now() - previous.at < 600_000) return
    const signal = AbortSignal.any([this.store.lifetime.signal, AbortSignal.timeout(10_000)])
    const task = adapter.describe(account, conversation, signal).then(details => {
      if (signal.aborted || epoch !== this.accountEpoch || this.descriptions.get(key)?.task !== task) return
      this.applyDetails(account.profile, conversation, details)
    }).catch(() => { /* The archived conversation remains usable while metadata is unavailable. */ })
    this.descriptions.set(key, { at: this.store.now(), epoch, peerId: conversation.peerId, task })
  }

  refreshDirectory(expected: string) {
    const account = this.store.readyAccount(expected)
    const { profile } = account
    const epoch = this.accountEpoch
    const key = JSON.stringify([profile, epoch])
    const pending = this.directories.get(key)
    if (pending) return pending
    const state = (directoryState: ChannelStatus['directoryState']) => {
      if (epoch === this.accountEpoch) this.store.statusValue = { ...this.store.statusValue, directoryState }
    }
    state('loading')
    const connection = this.store.watcher!.signal
    const signal = AbortSignal.any([this.store.lifetime.signal, connection])
    const task = this.store.adapter!.directory(account, signal).then(entries => {
      signal.throwIfAborted()
      if (epoch !== this.accountEpoch || this.store.statusValue.connectionState !== 'connected') throw conflict()
      this.store.atomic(() => {
        for (const entry of entries) {
          const { id, kind, title, peerId, updatedAt, ...visuals } = entry
          this.store.run(`INSERT INTO dt_conversation(profile,id,kind,title,peerId,directoryOnly,directoryAt,visuals)
            VALUES(?,?,?,?,?,1,?,?) ON CONFLICT(profile,id) DO UPDATE SET
              title = CASE WHEN excluded.title = excluded.id THEN title ELSE excluded.title END,
              peerId = CASE WHEN excluded.peerId IS NOT NULL AND (peerId IS NULL OR trim(peerId,char(9,10,13,32,160))='')
                THEN excluded.peerId ELSE peerId END, directoryAt = MAX(directoryAt, excluded.directoryAt),
              visuals = json_patch(visuals, excluded.visuals)
            WHERE kind = excluded.kind`, profile, id, kind, title, peerId ?? null, updatedAt, JSON.stringify(visuals))
        }
      })
      this.schedulePreviews({ account, entries, epoch, connection })
      this.initializedDirectories.add(profile)
      state('ready')
      this.syncAvatars(account, true)
      return { count: entries.length }
    }).catch(() => {
      state('failed')
      throw new ImError(503, 'offline')
    }).finally(() => this.directories.delete(key))
    this.directories.set(key, task)
    return task
  }

  private canRead(attempts: Map<string, number>, key: string, record = false) {
    if (this.store.now() - (attempts.get(key) ?? -Infinity) < UI_RETRY) return false
    if (record) {
      attempts.delete(key)
      if (attempts.size >= 1024) attempts.delete(attempts.keys().next().value!)
      attempts.set(key, this.store.now())
    }
    return true
  }

  private schedulePreviews(request: PreviewRequest, retryOnly = false) {
    if (!this.store.adapter?.preview || !this.previewActive(request)) return
    if (this.previewRun) {
      for (const entry of request.entries) {
        if (entry.updatedAt > (this.previewInFlight.get(entry.id) ?? Infinity) &&
            entry.updatedAt >= (this.previewRetries.get(entry.id)?.updatedAt ?? 0)) {
          this.previewRetries.set(entry.id, entry)
        }
      }
      this.queuedPreviews = this.mergePreviews(this.queuedPreviews, request)
      return
    }
    this.clearPreviewRetryTimer()
    const batch = retryOnly ? request : this.mergePreviews(this.deferredPreviews, request)
    if (!retryOnly) this.deferredPreviews = undefined
    this.previewRun = this.fillPreviews(batch).then(entries => {
      // Candidates beyond this batch can participate when another directory refresh arrives.
      if (!retryOnly && entries.length && this.previewActive(batch)) this.deferredPreviews = { ...batch, entries }
    }).catch(() => { /* Previews are best effort. */ }).finally(() => {
      this.previewRun = undefined
      const queued = this.queuedPreviews
      this.queuedPreviews = undefined
      if (queued) this.schedulePreviews(queued)
      else this.resumePreviewRetries(batch)
    })
  }

  private mergePreviews(previous: PreviewRequest | undefined, latest: PreviewRequest): PreviewRequest {
    if (previous?.epoch !== latest.epoch || previous.account.profile !== latest.account.profile || previous.connection !== latest.connection) return latest
    const entries = new Map(previous.entries.map(entry => [entry.id, entry]))
    for (const entry of latest.entries) entries.set(entry.id, entry)
    return { ...latest, entries: [...entries.values()] }
  }

  private previewActive({ epoch, connection }: Pick<PreviewRequest, 'epoch' | 'connection'>) {
    return !this.store.lifetime.signal.aborted && !connection.aborted && epoch === this.accountEpoch
      && this.store.statusValue.connectionState === 'connected'
  }

  private clearPreviewRetryTimer() {
    clearTimeout(this.previewRetryTimer)
    this.previewRetryTimer = undefined
  }

  private resumePreviewRetries(request: Pick<PreviewRequest, 'epoch' | 'connection' | 'account'>) {
    if (this.previewRun || !this.previewActive(request)) return
    this.clearPreviewRetryTimer()
    const now = this.store.now()
    let next = Infinity
    const entries: DirectoryEntry[] = []
    for (const [id, entry] of this.previewRetries) {
      const row = this.previewFreshness(request.account.profile, entry)
      if (!row || (row.remoteAt !== null && row.remoteAt >= entry.updatedAt)) {
        this.previewRetries.delete(id)
        continue
      }
      if (this.displayReads.has(JSON.stringify([request.account.profile, id, request.epoch]))) continue
      const due = (this.previewAttempts.get(JSON.stringify([request.account.profile, id])) ?? -Infinity) + UI_RETRY
      if (due <= now) entries.push(entry)
      else next = Math.min(next, due)
    }
    if (entries.length) this.schedulePreviews({ ...request, entries }, true)
    else if (next !== Infinity) this.previewRetryTimer = setTimeout(() => {
      this.previewRetryTimer = undefined
      this.resumePreviewRetries(request)
    }, next - now)
  }

  private previewFreshness(profile: string, { id, kind }: DirectoryEntry) {
    // Drafts participate in the visible summary, but cannot confirm the remote directory timestamp.
    return this.store.one<{ directoryAt: number; remoteAt: number | null }>(`
      SELECT c.directoryAt, (SELECT MAX(at) FROM (${remotePreviews})) AS remoteAt
      FROM dt_conversation c WHERE c.profile=? AND c.id=? AND c.kind=?`, profile, id, kind)
  }

  private async fillPreviews({ account, entries, epoch, connection }: PreviewRequest) {
    const adapter = this.store.adapter!
    const inFlight = this.previewInFlight = new Map<string, number>()
    const freshness = (target: DirectoryEntry) => this.previewFreshness(account.profile, target)
    const stale = (row: ReturnType<typeof freshness>) => row && (row.remoteAt === null || row.directoryAt > row.remoteAt)
    const candidates = entries.map(target => ({ target, key: JSON.stringify([account.profile, target.id]),
      readKey: JSON.stringify([account.profile, target.id, epoch]) }))
      .filter(({ target, key, readKey }) => !this.displayReads.has(readKey) &&
        this.canRead(this.previewAttempts, key) && stale(freshness(target)))
      .sort((a, b) => (this.previewAttempts.get(a.key) ?? Number.MIN_SAFE_INTEGER) -
        (this.previewAttempts.get(b.key) ?? Number.MIN_SAFE_INTEGER))
    const pending = candidates.slice(0, 12)
    if (!pending.length) return []
    const signal = AbortSignal.any([this.store.lifetime.signal, connection, AbortSignal.timeout(30_000)])
    const active = () => !signal.aborted && epoch === this.accountEpoch && this.store.statusValue.connectionState === 'connected'
    const aborted = Promise.withResolvers<void>()
    const onAbort = () => aborted.resolve()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const workers = Promise.allSettled(Array.from({ length: 3 }, async () => {
        while (pending.length && active()) {
          const { target, key, readKey } = pending.shift()!
          const row = freshness(target)
          if (this.displayReads.has(readKey) || !row || !stale(row) || !this.canRead(this.previewAttempts, key, true)) continue
          // A newer directory version arriving during this read can earn another attempt.
          this.previewRetries.delete(target.id)
          inFlight.set(target.id, row.directoryAt)
          try {
            const [message] = await adapter.preview!(account, target, signal)
            if (!message || !active() || this.displayReads.has(readKey)) continue
            const current = freshness(target)
            if (current && stale(current) && message.at >= (current.remoteAt ?? 0)) this.store.putDisplay(account, target.id, message)
          } catch { /* The list remains usable when individual previews cannot be read. */ }
          finally { inFlight.delete(target.id) }
        }
      }))
      await Promise.race([workers, aborted.promise])
    } finally { signal.removeEventListener('abort', onAbort) }
    return [...pending, ...candidates.slice(12)].map(({ target }) => target)
  }

  private applyDetails(profile: string, target: Pick<Conversation, 'id' | 'kind' | 'peerId'>,
    details: Awaited<ReturnType<NonNullable<ChannelAdapter['describe']>>>) {
    const { title, members, muted, ...visuals } = details
    this.store.run(`UPDATE dt_conversation SET title=CASE WHEN ?=id THEN title ELSE ? END,
      members=COALESCE(?,members),muted=COALESCE(?,muted),visuals=json_patch(visuals,?)
      WHERE profile=? AND id=? AND (kind='group' OR peerId IS ?)`,
    title, title, members ?? null, muted === undefined ? null : Number(muted), JSON.stringify(visuals), profile, target.id, target.peerId ?? null)
  }

  private cachedHistoryPeer(profile: string, conversation: string, selfId: string) {
    const history = this.store.one<{ evidenceType: string | null; peerId: string | null }>(`
      SELECT json_type(visuals,'$.historyPeer') AS evidenceType,
        CASE WHEN json_extract(visuals,'$.historyPeer.selfId')=? THEN json_extract(visuals,'$.historyPeer.peerId') END AS peerId
      FROM dt_conversation WHERE profile=? AND id=?`, selfId, profile, conversation)
    if (history?.evidenceType) return history.peerId ?? undefined

    // Previously loaded windows carry sender provenance on the display rows themselves.
    const senders = this.store.rows<{ sender: unknown; scope: unknown }>(`
      SELECT DISTINCT json_extract(value,'${this.store.identity.senderField}') AS sender, json_extract(value,'$.conversation') AS scope
      FROM dt_display_message WHERE profile=? AND conversation=?`, profile, conversation)
    const peers = new Set<string>()
    for (const { sender, scope } of senders) {
      if (typeof sender !== 'string' || !sender || sender.trim() !== sender || (scope !== null && scope !== conversation)) return
      if (sender !== selfId) peers.add(sender)
    }
    if (peers.size === 1) return peers.values().next().value
  }

  async refreshHistory(id: string, expected: string, onlyIfEmpty = false) {
    const account = this.store.readyAccount(expected)
    const { historyLoaded, ...target } = this.store.conversation(expected, id)
    const epoch = this.accountEpoch
    const key = JSON.stringify([expected, id, epoch])
    const pending = this.displayReads.get(key)
    if (pending) return pending
    // The automatic open loads a full window once, including when the window is empty.
    const loadHistory = !onlyIfEmpty || !historyLoaded
    const selfId = this.store.identity.self(account)
    const describe = this.store.adapter!.describe
    const findPeer = describe && selfId && target.kind === 'dm' && !target.peerId?.trim()
    const peerKey = JSON.stringify([expected, id, selfId])
    let peerId = !loadHistory && findPeer && this.canRead(this.peerAttempts, peerKey)
      ? this.cachedHistoryPeer(expected, id, selfId) : undefined
    if (!loadHistory && !peerId) return { count: 0 }
    const connection = this.store.watcher!.signal
    const signal = AbortSignal.any([this.store.lifetime.signal, connection, AbortSignal.timeout(20_000)])
    const active = () => !signal.aborted && epoch === this.accountEpoch && this.store.statusValue.connectionState === 'connected'
    const read = loadHistory ? this.store.adapter!.recentMessages(account, target, signal, findPeer ? {
      candidate: candidate => { if (candidate !== selfId) peerId = candidate },
    } : undefined) : Promise.resolve([])
    const task = read.then(async messages => {
      signal.throwIfAborted()
      if (!active()) throw conflict()
      if (loadHistory) this.store.atomic(() => {
        for (const message of messages) this.store.putDisplay(account, id, message)
        // Keep an explicit null when DWS could not verify the window, so a later read respects that decision.
        this.store.run(`UPDATE dt_conversation SET historyLoaded=1, visuals=CASE
            WHEN kind='dm' AND (peerId IS NULL OR trim(peerId,char(9,10,13,32,160))='')
            THEN json_set(visuals,'$.historyPeer',json(?)) ELSE visuals END
          WHERE profile=? AND id=?`, peerId ? JSON.stringify({ selfId, peerId }) : 'null', expected, id)
      })
      const candidate = peerId
      if (findPeer && describe && candidate && candidate !== selfId && !this.store.conversation(expected, id).peerId?.trim() &&
          this.canRead(this.peerAttempts, peerKey, true)) {
        try {
          const details = await describe.call(this.store.adapter, account, { ...target, peerId: candidate }, signal)
          if (active()) this.store.atomic(() => {
            const update = this.store.run(`UPDATE dt_conversation SET peerId=?, visuals=json_remove(visuals,'$.historyPeer')
              WHERE profile=? AND id=? AND kind='dm'
              AND (peerId IS NULL OR trim(peerId,char(9,10,13,32,160))='')`, candidate, expected, id)
            if (update.changes) this.applyDetails(expected, { ...target, peerId: candidate }, details)
          })
        } catch { /* A failed identity read leaves direct sends subject to peer_id_required. */ }
      } else if (loadHistory && describe && (target.kind === 'group' || target.peerId)) {
        this.describe(account, target)
      }
      return { count: messages.length }
    }).catch(() => { throw new ImError(503, 'offline') }).finally(() => {
      this.displayReads.delete(key)
      this.resumePreviewRetries({ account, epoch, connection })
    })
    this.displayReads.set(key, task)
    return task
  }

  async avatar(key: string, signal: AbortSignal) {
    const profile = this.store.profile()
    const epoch = this.accountEpoch
    if (!profile || !this.store.statusValue.loggedIn) return
    const image = await this.store.adapter?.avatars?.read(profile, key, signal)
    return epoch === this.accountEpoch ? image : undefined
  }

  async media(key: string, signal: AbortSignal) {
    const profile = this.store.profile()
    const epoch = this.accountEpoch
    if (!profile || !this.store.statusValue.loggedIn) return
    const image = await this.store.adapter?.media?.read(profile, key, signal)
    return epoch === this.accountEpoch ? image : undefined
  }

  syncAvatars(account: Account, force = false) {
    const adapter = this.store.adapter
    const connection = this.store.watcher?.signal
    if (!adapter?.avatarDirectory || !connection || connection.aborted || this.store.lifetime.signal.aborted) return
    const { profile } = account
    const epoch = this.accountEpoch
    const key = JSON.stringify([profile, epoch])
    if (this.avatarSyncs.has(key)) return
    const last = this.store.avatarSyncedAt(profile)
    const ttl = force ? AVATAR_FORCE_COOLDOWN : AVATAR_TTL
    if (last > 0 && this.store.now() - last < ttl) return
    const preferred = this.store.rows<{ id: string }>(
      "SELECT id FROM dt_conversation WHERE profile=? AND kind='group' ORDER BY directoryAt DESC LIMIT 30", profile,
    ).map(row => row.id)
    const signal = AbortSignal.any([this.store.lifetime.signal, connection, AbortSignal.timeout(90_000)])
    const task = adapter.avatarDirectory(account, signal, preferred).then(directory => {
      if (signal.aborted || epoch !== this.accountEpoch) return
      const hasAny = Object.keys(directory.people.open).length || Object.keys(directory.people.user).length
        || Object.keys(directory.people.nick).length || Object.keys(directory.groups).length
      if (!hasAny) return
      this.store.atomic(() => this.store.saveAvatars(profile, directory))
      const current = this.store.statusValue.account
      if (current?.profile === profile) {
        this.store.statusValue = { ...this.store.statusValue, account: this.store.hydrateAccount(current) }
      }
    }).catch(() => { /* Avatar discovery is best-effort and never affects catch-up completeness. */ })
      .finally(() => this.avatarSyncs.delete(key))
    this.avatarSyncs.set(key, task)
  }

  async idle() {
    await Promise.allSettled([this.previewRun, ...this.directories.values(), ...this.displayReads.values(),
      ...this.avatarSyncs.values(), ...[...this.descriptions.values()].map(value => value.task)])
  }
}
