import type { Account, ChatMessage, Conversation, Draft, SendState, ChatPage, ChannelStatus } from './types.ts'
import type { AvatarDirectory, ChannelAdapter, HistoryTarget, IdentityResolver } from './adapter.ts'
import { avatarSyncedAt, hydrateAccountAvatar, initAvatarTables, resolveGroupAvatars, resolvePersonAvatar, saveAvatarDirectory } from './avatar-store.ts'
import { priority, type MemoryInput } from '../brain/memory-port.ts'
import { ImError } from './errors.ts'
import { extractMediaRefs } from './media-proxy.ts'
import { normalizeOutbound } from './text.ts'
import { createHash } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
export const reviewStates = "'pending_review', 'stale_pending', 'send_failed', 'blocked_for_review', 'ask_owner'"
export const remotePreviews = `
  SELECT at, text, priority, tie FROM (
    SELECT m.at,m.text,3 AS priority,m.seq AS tie FROM dt_message m
    WHERE m.profile=c.profile AND m.conversation=c.id AND trim(m.text,char(9,10,13,32))<>''
    ORDER BY m.at DESC,m.seq DESC LIMIT 1
  ) UNION ALL SELECT at, text, priority, tie FROM (
    SELECT h.at,json_extract(h.value,'$.text') AS text,1 AS priority,h.seq AS tie FROM dt_display_message h
    WHERE h.profile=c.profile AND h.conversation=c.id AND trim(json_extract(h.value,'$.text'),char(9,10,13,32))<>''
      AND NOT EXISTS (SELECT 1 FROM dt_message m WHERE m.profile=h.profile AND m.conversation=h.conversation AND m.id=h.id
        AND trim(m.text,char(9,10,13,32))<>'')
    ORDER BY h.at DESC,h.seq DESC LIMIT 1
  )`
const preview = `${remotePreviews} UNION ALL SELECT at, text, priority, tie FROM (
    SELECT d.at,json_extract(d.value,'$.text') AS text,2 AS priority,d.rowid AS tie FROM dt_draft d
    WHERE d.profile=c.profile AND d.conversation=c.id AND d.state IN (${reviewStates})
      AND trim(json_extract(d.value,'$.text'),char(9,10,13,32))<>''
    ORDER BY d.at DESC,d.rowid DESC LIMIT 1
  ) ORDER BY at DESC,priority DESC,tie DESC LIMIT 1`
export const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export interface SendRow {
  key: string; profile: string; conversation: string; clientId: string; draftId: string | null
  text: string; replyTo: string | null; state: SendState; messageId: string | null
}
export interface DraftRow { value: string; cutoff: number; expired: number | null; previousState: Draft['state'] | null }
export const conflict = () => new ImError(409, 'conflict')
export const missing = () => new ImError(404, 'missing')

/** Owns archive SQL and recovery. Browsing writes only to directory and display rows. */
export class ArchiveStore {
  statusValue: ChannelStatus
  readonly lifetime = new AbortController()
  watcher?: AbortController
  constructor(private readonly db: DatabaseSync, readonly atomic: <T>(work: () => T) => T,
    readonly adapter: ChannelAdapter | undefined, readonly identity: IdentityResolver,
    readonly now: () => number, readonly report: (error: unknown) => void, selectedProfile?: string, expected = !!adapter) {
    this.statusValue = { loggedIn: false, connectionState: 'disconnected', reason: adapter ? 'signed_out' : expected ? 'cli_unavailable' : 'disabled' }
    if (!/^\$\.\w+$/.test(identity.senderField)) throw new Error('Unsupported identity field')
    initialize(db)
    db.exec(`
      UPDATE dt_job SET state = 'queued' WHERE state = 'running';
      UPDATE dt_send SET state = 'delivery_unknown' WHERE state = 'sending';
    `)
    this.atomic(() => {
      for (const row of this.rows<DraftRow>("SELECT value, cutoff FROM dt_draft WHERE state = 'sending'")) {
        this.put({ ...this.draftValue(row), state: 'delivery_unknown' })
      }
    })
    const profile = selectedProfile || this.one<{ profile: string }>('SELECT profile FROM dt_active WHERE id = 1')?.profile
    const saved = profile && this.one<{ account: string; lastEvent: number | null }>('SELECT account, lastEvent FROM dt_profile WHERE profile = ?', profile)
    if (saved) {
      const { profile, userId, name, org } = JSON.parse(saved.account) as Account
      this.statusValue = { ...this.statusValue, account: this.hydrateAccount({ profile, userId, name, org }), lastEventAt: saved.lastEvent ?? undefined }
    }
  }

  blocked(profile: string, id: string) {
    return !!this.one("SELECT 1 FROM im_block WHERE profile=? AND id=? AND reason!='restored'", profile, id)
  }
  block(profile: string, id: string, reason?: string) {
    if (!reason) this.run("INSERT OR REPLACE INTO im_block VALUES(?,?,'restored')", profile, id)
    else {
      this.run('INSERT OR REPLACE INTO im_block VALUES(?,?,?)', profile, id, reason)
      this.run('DELETE FROM im_release WHERE profile=? AND id=?', profile, id)
    }
  }
  blockedList(profile: string) {
    return this.rows<{ id: string; reason: string }>("SELECT id,reason FROM im_block WHERE profile=? AND reason!='restored'", profile)
  }
  filter(type: 'bot' | 'service', enabled?: boolean) {
    const key = 'filter-' + type
    if (enabled === false) this.run('DELETE FROM im_block WHERE reason=?', type)
    if (enabled !== undefined) this.run('INSERT OR REPLACE INTO im_settings VALUES(?,?)', key, String(enabled))
    return this.one<{ value: string }>('SELECT value FROM im_settings WHERE key=?', key)?.value !== 'false'
  }
  suppress(profile: string, id: string, type?: 'bot' | 'service') {
    const rule = this.one<{ reason: string }>('SELECT reason FROM im_block WHERE profile=? AND id=?', profile, id)
    if (rule?.reason === 'restored') return false
    if (rule?.reason === 'manual') return true
    if (type && this.filter(type)) {
      this.block(profile, id, type)
      return true
    }
    return !!rule && this.filter(rule.reason === 'service' ? 'service' : 'bot')
  }
  replies() {
    return this.rows<DraftRow>(`SELECT value FROM dt_draft WHERE profile=? AND state NOT IN
      ('dismissed','no_reply') ORDER BY state='blocked_for_review' DESC,at DESC LIMIT 500`, this.profile() ?? '')
      .map(row => this.draftValue(row))
  }
  externalReply(profile: string, message: ChatMessage) {
    if (!message.replyTo) return
    const row = this.one<DraftRow>(`SELECT value FROM dt_draft WHERE profile=? AND conversation=? AND
      json_extract(value,'$.replyTo')=? AND state IN (${reviewStates},'generating','regenerating','generation_failed','deferred','dismissed')`,
    profile, message.conversation, message.replyTo)
    if (!row || message.at < (this.message(profile, message.replyTo)?.at ?? Infinity)) return
    const draft = this.draftValue(row)
    this.put({ ...draft, state: 'replied_externally', revision: draft.revision + 1 })
  }

  avatarSyncedAt(profile: string) { return avatarSyncedAt(this.db, profile) }
  saveAvatars(profile: string, directory: AvatarDirectory) { saveAvatarDirectory(this.db, profile, directory, this.now()) }
  hydrateAccount(account: Account) { return hydrateAccountAvatar(this.db, this.adapter, account, this.identity.self(account)) }
  rows<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as unknown as T[] }
  one<T>(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as T | undefined }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args) }
  targets(profile: string): HistoryTarget[] {
    return this.rows<HistoryTarget>(`SELECT id, kind, title, peerId FROM dt_conversation c WHERE profile = ?
      AND (directoryOnly = 0 OR EXISTS (SELECT 1 FROM dt_send s WHERE s.profile = c.profile AND s.conversation = c.id))`, profile).map(row => ({
      ...row, receipts: this.rows<{ messageId: string }>(`SELECT messageId FROM dt_send WHERE profile=? AND conversation=?
        AND state='delivery_unknown' AND messageId IS NOT NULL`, profile, row.id).map(send => send.messageId),
      threads: this.rows<{ id: string }>('SELECT id FROM dt_thread WHERE profile = ? AND conversation = ?', profile, row.id).map(thread => thread.id),
    }))
  }
  profile(expected?: string) {
    const active = this.statusValue.account?.profile
    if (expected !== undefined && expected !== active) throw conflict()
    return active
  }
  requireProfile(expected: string) {
    const profile = this.profile(expected)
    if (!profile) throw missing()
    return profile
  }
  conversation(profile: string, id: string) {
    const row = this.one<Conversation & { historyLoaded: number }>(
      'SELECT id, kind, title, peerId, historyLoaded FROM dt_conversation WHERE profile = ? AND id = ?', profile, id)
    if (!row) throw missing()
    return row
  }
  draftValue(row: DraftRow): Draft {
    const draft = JSON.parse(row.value) as Draft
    return { ...draft, text: normalizeOutbound(draft.text), originalText: normalizeOutbound(draft.originalText),
      ...(draft.submittedText !== undefined ? { submittedText: normalizeOutbound(draft.submittedText) } : {}) }
  }
  requireDraft(profile: string, id: string, revision: number) {
    const row = this.one<DraftRow>('SELECT value, cutoff, expired, previousState FROM dt_draft WHERE profile = ? AND id = ?', profile, id)
    if (!row) throw missing()
    const draft = this.draftValue(row)
    if (draft.revision !== revision) throw conflict()
    return { draft, row }
  }
  put(draft: Draft) {
    this.run('UPDATE dt_draft SET value = ?, state = ?, at = ? WHERE id = ?', JSON.stringify(draft), draft.state, draft.at, draft.id)
  }
  message(profile: string, id: string): ChatMessage | undefined {
    const row = this.one<{ value: string }>('SELECT value FROM dt_message WHERE profile = ? AND id = ?', profile, id)
    return row && JSON.parse(row.value) as ChatMessage
  }
  persistMessage(profile: string, message: ChatMessage, raw?: unknown) {
    return this.run(`INSERT INTO dt_message(profile,id,conversation,at,own,mentioned,senderId,text,clientId,value,raw)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, profile, message.id, message.conversation, message.at, Number(message.own),
    Number(message.mentioned), message.senderId, message.text, message.clientMsgId ?? null, JSON.stringify(message), raw === undefined ? null : JSON.stringify(raw))
  }

  context(profile: string, conversation: string) {
    const rows = this.rows<{ value: string }>('SELECT value FROM dt_message WHERE profile = ? AND conversation = ? ORDER BY at DESC, seq DESC LIMIT 24', profile, conversation)
    let left = 12_000
    return rows.map(row => {
      const { id, at, sender, senderId, text, own } = JSON.parse(row.value) as ChatMessage
      const cut = text.slice(0, Math.min(left, 2500))
      left -= cut.length
      return { id, at, sender, senderId, text: cut, own }
    }).reverse()
  }
  observationContext(profile: string, source: ChatMessage) {
    const nearby = (before: boolean) => {
      const comparator = before ? '<' : '>'
      const order = before ? 'DESC' : 'ASC'
      return this.rows<{ value: string }>(`SELECT value FROM dt_message WHERE profile = ? AND conversation = ?
        AND (at, seq) ${comparator} (?, (SELECT seq FROM dt_message WHERE profile = ? AND id = ?))
        ORDER BY at ${order}, seq ${order} LIMIT 12`, profile, source.conversation, source.at, profile, source.id)
        .map(row => JSON.parse(row.value) as ChatMessage)
    }
    const before = nearby(true), after = nearby(false)
    const bounded = (message: ChatMessage, max: number) => {
      const { id, at, sender, senderId, text, own, replyTo } = message
      return { id, at, sender, senderId, text: text.slice(0, max), own, replyTo }
    }
    const quoted = source.replyTo ? this.message(profile, source.replyTo) : undefined
    return { source: { ...bounded(source, 4000), ...(quoted?.conversation === source.conversation ? { quote: bounded(quoted, 800) } : {}) },
      conversationContext: [
      ...before.reverse().map(message => bounded(message, 300)), ...after.map(message => bounded(message, 300)),
    ] }
  }

  participants(profile: string, conversation: string) {
    return this.rows<{ senderId: string }>(`SELECT DISTINCT senderId FROM dt_message WHERE profile = ? AND conversation = ? AND own = 0`, profile, conversation)
      .map(row => row.senderId)
  }
  enqueue(kind: MemoryInput['kind'], profile: string, message: ChatMessage, peer: Pick<Conversation, 'id' | 'kind' | 'title'>,
    revision: number, details: Pick<MemoryInput, 'originalDraft' | 'correctionFeedback' | 'editedText'> = {}, draftId?: string) {
    const id = hash(kind, profile, draftId ?? message.id, String(revision))
    const input: MemoryInput = { kind, account: profile, conversation: peer.id, participants: this.participants(profile, peer.id),
      sourceId: message.id, sourceAt: kind === 'observation' ? message.at : this.now(), revision,
      peerInfo: { id: message.senderId, name: message.sender, kind: peer.kind },
      conversationContext: kind === 'observation' ? [] : this.context(profile, peer.id), ...details }
    this.run(`INSERT OR IGNORE INTO dt_job(id,profile,conversation,kind,state,priority,at,input,draftId)
      VALUES(?,?,?,?,'queued',?,?,?,?)`, id, profile, peer.id, kind, priority[kind], this.now(), JSON.stringify(input), draftId ?? null)
    return id
  }

  pending() {
    const profile = this.profile()
    const count = profile ? this.one<{ count: number }>(`SELECT COUNT(*) AS count FROM dt_draft WHERE profile = ? AND state IN (${reviewStates})`, profile)?.count ?? 0 : 0
    return { count }
  }
  reclassifyDisplay(account: Account) {
    this.run(`UPDATE dt_display_message SET value=json_set(value,'$.own',json(CASE WHEN
      json_extract(value,'${this.identity.senderField}')=? THEN 'true' ELSE 'false' END))
      WHERE profile=? AND json_extract(value,'$.own') IS NOT
        COALESCE(json_extract(value,'${this.identity.senderField}')=?,0)`,
    this.identity.self(account) ?? null, account.profile, this.identity.self(account) ?? null)
  }

  putDisplay(account: Account, id: string, message: ChatMessage) {
    if (message.conversation !== id) return
    const value = { ...message, own: !!this.identity.sender(message) && this.identity.sender(message) === this.identity.self(account) }
    this.run(`INSERT INTO dt_display_message(profile,id,conversation,at,value)
      VALUES(?,?,?,?,?) ON CONFLICT(profile,id) DO UPDATE SET value = json_set(json_patch(dt_display_message.value, excluded.value),'$.at',dt_display_message.at)
      WHERE conversation = excluded.conversation AND
        (json_extract(dt_display_message.value,'${this.identity.senderField}') IS NULL OR json_extract(excluded.value,'${this.identity.senderField}') IS NOT NULL)
        AND (at = excluded.at OR
          (json_extract(dt_display_message.value,'${this.identity.senderField}') IS NULL AND json_extract(excluded.value,'${this.identity.senderField}') IS NOT NULL))`,
    account.profile, message.id, id, message.at, JSON.stringify(value))
  }

  conversations(search = '') {
    const profile = this.profile()
    if (!profile) return { profile: '', items: [] as Conversation[] }
    const query = search.trim().slice(0, 200)
    const rows = this.rows<Conversation & { mention: number; pin: number; mutedFlag: number | null; memberCount: number | null; visuals: string; summary: string | null }>(`
      SELECT c.id,c.kind,c.title,c.peerId,c.pinned AS pin,c.muted AS mutedFlag,c.members AS memberCount,c.visuals,
        (SELECT COUNT(*) FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id AND m.own=0 AND m.seq>c.readSeq) AS unreadCount,
        (SELECT COUNT(*) FROM dt_draft d WHERE d.profile=c.profile AND d.conversation=c.id AND d.state IN (${reviewStates})) AS pendingDraftCount,
        EXISTS(SELECT 1 FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id AND m.mentioned=1 AND m.seq>c.readSeq) AS mention,
        MAX(c.directoryAt, COALESCE((SELECT MAX(at) FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id),0),
          COALESCE((SELECT MAX(at) FROM dt_display_message h WHERE h.profile=c.profile AND h.conversation=c.id),0),
          COALESCE((SELECT MAX(at) FROM dt_draft d WHERE d.profile=c.profile AND d.conversation=c.id AND d.state IN (${reviewStates})),0)) AS updatedAt,
        (SELECT json_array(at,text) FROM (${preview})) AS summary
      FROM dt_conversation c WHERE c.profile=? AND (?='' OR instr(lower(c.title), lower(?))>0 OR EXISTS
        (SELECT 1 FROM dt_message m WHERE m.profile=c.profile AND m.conversation=c.id AND instr(lower(m.text),lower(?))>0) OR EXISTS
        (SELECT 1 FROM dt_display_message h WHERE h.profile=c.profile AND h.conversation=c.id AND instr(lower(json_extract(h.value,'$.text')),lower(?))>0))
      ORDER BY pin DESC,updatedAt DESC,c.id`, profile, query, query, query, query)
    return { profile, items: rows.map(({ pin, mention, mutedFlag, memberCount, visuals, summary, ...row }) => {
      const [previewAt, preview] = summary ? JSON.parse(summary) as [number, string] : [undefined, '']
      const { avatarUrl, memberAvatars, org, groupTag } = JSON.parse(visuals) as Pick<Conversation, 'avatarUrl' | 'memberAvatars' | 'org' | 'groupTag'>
      const resolvedAvatar = this.adapter?.avatars?.has(profile, avatarUrl) ? avatarUrl
        : row.kind === 'dm' ? resolvePersonAvatar(this.db, this.adapter, profile, { open: row.peerId ?? undefined, nick: row.title }) : undefined
      const keptMembers = memberAvatars?.filter(path => this.adapter?.avatars?.has(profile, path))
      const resolvedMembers = keptMembers?.length ? keptMembers
        : row.kind === 'group' ? resolveGroupAvatars(this.db, this.adapter, profile, row.id) : undefined
      return { ...row, previewAt, preview, pinned: !!pin, hasMentionMe: !!mention, org, groupTag,
        avatarUrl: resolvedAvatar, memberAvatars: resolvedMembers,
        ...(mutedFlag === null ? {} : { muted: !!mutedFlag }), ...(memberCount === null ? {} : { members: memberCount }) }
    }) }
  }
  mark(id: string, profile: string, pinned?: boolean, read = true) {
    this.requireProfile(profile)
    this.conversation(profile, id)
    if (read) this.run(`UPDATE dt_conversation SET readSeq = COALESCE((SELECT MAX(seq) FROM dt_message WHERE profile = ? AND conversation = ?),0)
      WHERE profile = ? AND id = ?`, profile, id, profile, id)
    if (pinned !== undefined) this.run('UPDATE dt_conversation SET pinned = ? WHERE profile = ? AND id = ?', Number(pinned), profile, id)
    return { updated: true as const }
  }
  messages(id: string, expected: string, before?: number): ChatPage {
    const profile = this.requireProfile(expected)
    this.conversation(profile, id)
    // Display history has its own sequence and never participates in intake deduplication.
    // Negative cursors address it without changing the existing positive archive cursor format.
    const page = this.db.prepare(`
      WITH visible AS (
        SELECT m.seq,m.at,m.value,m.raw,h.value AS display FROM dt_message m LEFT JOIN dt_display_message h
          ON h.profile=m.profile AND h.conversation=m.conversation AND h.id=m.id
          WHERE m.profile = $profile AND m.conversation = $id
        UNION ALL
        SELECT -h.seq,h.at,h.value,NULL,NULL FROM dt_display_message h WHERE profile = $profile AND conversation = $id
          AND NOT EXISTS (SELECT 1 FROM dt_message m WHERE m.profile=h.profile AND m.conversation=h.conversation AND m.id=h.id)
      ), boundary AS (
        SELECT at FROM dt_message WHERE profile = $profile AND conversation = $id AND seq = $before
        UNION ALL
        SELECT at FROM dt_display_message WHERE profile = $profile AND conversation = $id AND seq = -$before
      )
      SELECT seq,value,raw,display FROM visible WHERE $before IS NULL OR (at,seq) < ((SELECT at FROM boundary),$before)
      ORDER BY at DESC,seq DESC LIMIT 61`).all({ profile, id, before: before ?? null }) as { seq: number; value: string; raw: string | null; display: string | null }[]
    const drafts = before === undefined ? this.rows<DraftRow>(`SELECT value, cutoff FROM dt_draft WHERE profile = ? AND conversation = ?
      AND state NOT IN ('sent','dismissed','no_reply','replied_externally') ORDER BY at`, profile, id).map(row => this.draftValue(row)) : []
    const manualSends = before === undefined ? this.rows<{ clientMsgId: string; state: SendState }>(
      "SELECT clientId AS clientMsgId,state FROM dt_send WHERE profile = ? AND conversation = ? AND draftId IS NULL AND state != 'sent'", profile, id) : []
    const account = this.statusValue.account && this.hydrateAccount(this.statusValue.account)
    const messages = page.slice(0, 60).reverse().map(({ seq, value, raw, display }) => {
      const message = JSON.parse(value) as ChatMessage
      const metadata = display ? JSON.parse(display) as ChatMessage : undefined
      const open = this.identity.sender(message) || (metadata && this.identity.sender(metadata)) || (raw ? this.identity.fromRaw(JSON.parse(raw)) : '')
      const own = !!open && open === (account && this.identity.self(account))
      const path = own && account?.avatarUrl || metadata?.senderAvatarUrl || message.senderAvatarUrl
      const senderAvatarUrl = this.adapter?.avatars?.has(profile, path) ? path : own ? account?.avatarUrl
        : resolvePersonAvatar(this.db, this.adapter, profile, { open: open || undefined, user: message.senderId, nick: message.sender })
      const refs = extractMediaRefs(message.text)
      const media: Record<string, string> = {}
      for (const resourceId of refs.mediaIds) {
        const mapped = this.adapter?.media?.register({ profile, conversation: id, messageId: message.id, resourceId })
        if (mapped) media[resourceId] = mapped
      }
      for (const link of refs.urls) {
        const mapped = this.adapter?.avatars?.register(profile, link)
        if (mapped) media[link] = mapped
      }
      let replyQuote = metadata?.replyQuote ?? message.replyQuote
      if (message.replyTo && !replyQuote) {
        const cited = this.message(profile, message.replyTo) ?? this.displayMessage(profile, id, message.replyTo)
        if (cited?.conversation === id) replyQuote = { sender: cited.sender, text: cited.text.slice(0, 400) }
      }
      return { ...message, own, sender: own ? account!.name : message.sender, ...this.identity.provenance(open || undefined),
        senderAvatarUrl,
        readState: metadata?.readState ?? message.readState, aiSent: metadata?.aiSent ?? message.aiSent,
        ...(replyQuote ? { replyQuote } : {}), ...(Object.keys(media).length ? { media } : {}),
        ...(seq < 0 ? { displayOnly: true as const } : {}) }
    })
    return { profile, conversation: id, messages, drafts,
      earlierCursor: page.length > 60 ? page[59]!.seq : null, manualSends }
  }
  private displayMessage(profile: string, conversation: string, id: string) {
    const row = this.one<{ value: string }>('SELECT value FROM dt_display_message WHERE profile=? AND conversation=? AND id=?', profile, conversation, id)
    return row ? JSON.parse(row.value) as ChatMessage : undefined
  }

  readyAccount(expected: string) {
    this.requireProfile(expected)
    if (!this.adapter || this.statusValue.connectionState !== 'connected') throw new ImError(503, 'offline')
    return this.statusValue.account!
  }
  newer(profile: string, id: string, cutoff: number, at = 0) {
    return this.one<{ count: number }>('SELECT COUNT(*) AS count FROM dt_message WHERE profile=? AND conversation=? AND own=0 AND seq>? AND at>=?', profile, id, cutoff, at)?.count ?? 0
  }
}

function initialize(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dt_profile (profile TEXT PRIMARY KEY, account TEXT NOT NULL, checkpoint INTEGER, lastEvent INTEGER, catchupStart INTEGER);
    CREATE TABLE IF NOT EXISTS dt_active (id INTEGER PRIMARY KEY CHECK(id = 1), profile TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dt_conversation (
      profile TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, peerId TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, readSeq INTEGER NOT NULL DEFAULT 0, members INTEGER, muted INTEGER,
      directoryOnly INTEGER NOT NULL DEFAULT 0, directoryAt INTEGER NOT NULL DEFAULT 0,
      historyLoaded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(profile, id)
    );
    CREATE TABLE IF NOT EXISTS dt_message (
      seq INTEGER PRIMARY KEY, profile TEXT NOT NULL, id TEXT NOT NULL, conversation TEXT NOT NULL, at INTEGER NOT NULL,
      own INTEGER NOT NULL, mentioned INTEGER NOT NULL, senderId TEXT NOT NULL, text TEXT NOT NULL,
      clientId TEXT, value TEXT NOT NULL, raw TEXT, UNIQUE(profile, id), UNIQUE(profile, clientId)
    );
    CREATE INDEX IF NOT EXISTS dt_message_chat ON dt_message(profile, conversation, at, seq);
    CREATE TABLE IF NOT EXISTS dt_display_message (
      seq INTEGER PRIMARY KEY, profile TEXT NOT NULL, id TEXT NOT NULL, conversation TEXT NOT NULL, at INTEGER NOT NULL,
      value TEXT NOT NULL, UNIQUE(profile, id)
    );
    CREATE INDEX IF NOT EXISTS dt_display_chat ON dt_display_message(profile, conversation, at, seq);
    CREATE TABLE IF NOT EXISTS dt_thread (profile TEXT NOT NULL, conversation TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(profile, conversation, id));
    CREATE TABLE IF NOT EXISTS dt_draft (
      id TEXT PRIMARY KEY, profile TEXT NOT NULL, conversation TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
      cutoff INTEGER NOT NULL, expired INTEGER, previousState TEXT, value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dt_draft_chat ON dt_draft(profile, conversation, state);
    CREATE TABLE IF NOT EXISTS dt_send (
      key TEXT PRIMARY KEY, profile TEXT NOT NULL, conversation TEXT NOT NULL, clientId TEXT NOT NULL, draftId TEXT,
      text TEXT NOT NULL, replyTo TEXT, state TEXT NOT NULL, messageId TEXT, UNIQUE(profile, clientId)
    );
    CREATE INDEX IF NOT EXISTS dt_send_message ON dt_send(profile, messageId);
    CREATE TABLE IF NOT EXISTS dt_job (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, profile TEXT NOT NULL, conversation TEXT NOT NULL,
      kind TEXT NOT NULL, state TEXT NOT NULL, priority INTEGER NOT NULL, at INTEGER NOT NULL,
      version INTEGER, input TEXT NOT NULL, draftId TEXT
    );
    CREATE TABLE IF NOT EXISTS im_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS im_block (profile TEXT, id TEXT, reason TEXT, PRIMARY KEY(profile,id));
    CREATE TABLE IF NOT EXISTS im_release (profile TEXT, id TEXT, epoch TEXT, since INTEGER, PRIMARY KEY(profile,id));
    CREATE TABLE IF NOT EXISTS im_eligible (draft TEXT PRIMARY KEY, epoch TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS im_group (id TEXT PRIMARY KEY, profile TEXT, plan TEXT, stage TEXT, conversation TEXT);
  `)
  if (!db.prepare('PRAGMA table_info(dt_profile)').all().some(column => column.name === 'catchupStart')) {
    db.exec('ALTER TABLE dt_profile ADD COLUMN catchupStart INTEGER')
  }
  const conversationColumns = db.prepare('PRAGMA table_info(dt_conversation)').all().map(column => column.name)
  if (!conversationColumns.includes('visuals')) db.exec("ALTER TABLE dt_conversation ADD COLUMN visuals TEXT NOT NULL DEFAULT '{}'")
  if (!conversationColumns.includes('directoryOnly')) db.exec('ALTER TABLE dt_conversation ADD COLUMN directoryOnly INTEGER NOT NULL DEFAULT 0')
  if (!conversationColumns.includes('directoryAt')) db.exec('ALTER TABLE dt_conversation ADD COLUMN directoryAt INTEGER NOT NULL DEFAULT 0')
  if (!conversationColumns.includes('historyLoaded')) db.exec('ALTER TABLE dt_conversation ADD COLUMN historyLoaded INTEGER NOT NULL DEFAULT 0')
  initAvatarTables(db)
}

/** Copy first, verify every value, then retire the M0 tables. A crash between commits is replayable even under WAL. */
export function openArchive(stateDir: string) {
  const path = join(stateDir, 'im-archive.sqlite')
  const db = new DatabaseSync(path)
  const atomic = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      db.exec('COMMIT')
      return value
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }
  try {
    chmodSync(path, 0o600)
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
    initialize(db)
    db.prepare('ATTACH DATABASE ? AS legacy').run(join(stateDir, 'orchestrator.sqlite'))
    const tables = ['dt_profile','dt_active','dt_conversation','dt_message','dt_display_message','dt_thread','dt_draft','dt_send','dt_job']
      .filter(name => db.prepare("SELECT 1 FROM legacy.sqlite_master WHERE type='table' AND name=?").get(name))
    if (tables.length) {
      const verify = () => {
        for (const table of tables) {
          const columns = db.prepare(`PRAGMA legacy.table_info(${table})`).all().map(row => {
            if (!/^\w+$/.test(String(row.name))) throw new Error('Invalid legacy archive column')
            return row.name
          }).join(',')
          const from = `SELECT rowid,${columns} FROM legacy.${table}`
          const to = `SELECT rowid,${columns} FROM main.${table}`
          if (!db.prepare(`SELECT 1 FROM main.${table} LIMIT 1`).get())
            db.exec(`INSERT INTO main.${table}(rowid,${columns}) ${from}`)
          if (db.prepare(`${from} EXCEPT ${to}`).get() || db.prepare(`${to} EXCEPT ${from}`).get())
            throw new Error('Conflicting IM archives. Migration stopped.')
        }
      }
      atomic(verify)
      if (db.prepare('PRAGMA main.quick_check').get()?.quick_check !== 'ok') throw new Error('Archive integrity failure')
      atomic(() => {
        verify()
        for (const name of tables) db.exec(`DROP TABLE legacy.${name}`)
      })
    }
    db.exec('DETACH DATABASE legacy')
    return { db, atomic, close: () => db.close() }
  } catch (error) { db.close(); throw error }
}
