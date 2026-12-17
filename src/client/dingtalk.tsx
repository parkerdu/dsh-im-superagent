import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type SetStateAction } from 'react'
import type { Account, ChatMessage, Conversation, DingTalkStatus, Draft, JobView, ProjectionIssue, SendState } from '../dingtalk/types.ts'
import { ApiError, setDingTalkPanelProof, usePoll } from './api.ts'
import { Button, Icon, Input, Modal, Pill, Tag, type IconName } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { readableMarkers, type T } from './text.ts'
import { DingAvatar } from './ding-avatar.tsx'
import { linkify } from './markdown.ts'
import { MarkdownLite } from './widgets.tsx'

export const DINGTALK_POLL = 1800
const groupFilters = { all: 'inbox', pinned: 'pin', unread: 'message', mention: 'mention', dm: 'user', group: 'group', review: 'review' } as const
type Filter = keyof typeof groupFilters
const filters = Object.keys(groupFilters) as Filter[]
const matchesGroup = {
  all: () => true, pinned: (item: Conversation) => item.pinned, unread: (item: Conversation) => item.unreadCount > 0,
  mention: (item: Conversation) => item.hasMentionMe, dm: (item: Conversation) => item.kind === 'dm',
  group: (item: Conversation) => item.kind === 'group', review: (item: Conversation) => item.pendingDraftCount > 0,
} satisfies Record<Filter, (item: Conversation) => boolean>
const time = (at: number, t: T, date = false) => new Date(at).toLocaleString(t('lang') === 'en' ? 'en' : 'zh-CN', {
  ...(date ? { month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit',
})
const countText = (count: number) => count > 99 ? '99+' : count
const reviewable = (draft: Draft) => ['pending_review', 'stale_pending', 'send_failed', 'blocked_for_review', 'ask_owner'].includes(draft.state)
const failureKey = (error: unknown) => {
  if (error instanceof ApiError) {
    if (error.details.dingtalkCode === 'approval_required') return 'ding.error.approvalRequired'
    if (error.details.dingtalkCode === 'approval_invalid') return 'ding.error.approvalInvalid'
    if (error.details.dingtalkCode === 'stale') return 'ding.error.stale'
    if (error.details.dingtalkCode === 'undo_expired') return 'ding.error.undo'
    if (error.details.dingtalkCode === 'peer_id_required') return 'ding.error.peerIdRequired'
    if (error.status === 409) return 'ding.error.conflict'
    if (error.status === 503 || error.status === 0) return 'ding.error.offline'
  }
  return 'ding.error.request'
}
function GroupButton({ icon, label, count = 0, onClick, active, error }: {
  icon: IconName; label: string; count?: number; onClick: () => void; active?: boolean; error?: boolean
}) {
  return <Button className="ding-group-button" size="sm" icon={<Icon name={icon} size={16} />} title={label} aria-label={label}
    aria-pressed={active} data-error={error} onClick={onClick}>
    <span className="ding-group-label">{label}</span>{count > 0 && <span className="ding-group-count" aria-label={String(count)}>{countText(count)}</span>}
  </Button>
}
const shortDate = (at: number) => {
  const date = new Date(at)
  const pad = (part: number) => String(part).padStart(2, '0')
  return date.toDateString() === new Date().toDateString() ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

type DraftEntry = { mode: 'edit' | 'correct'; revision: number; original: string; initial: string; value: string }
type ComposeEntry = { text: string; clientId: string; quote?: ChatMessage; attempt?: SendState }
const emptyCompose: ComposeEntry = { text: '', clientId: '' }
const modalOpen = () => !!document.querySelector('.dt-modal[aria-modal="true"]')
function useOutsidePointer(open: boolean, inside: string, close: () => void) {
  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(inside)) close()
    }
    document.addEventListener('pointerdown', pointer)
    return () => document.removeEventListener('pointerdown', pointer)
  }, [open, inside, close])
}

function UnlockPanel({ close }: { close: () => void }) {
  const { t, call, notify } = usePanel()
  const [unlocking, setBusy] = useState(false)
  const busy = useRef(false)
  const [error, setError] = useState(false)
  const [secret, setSecret] = useState('')
  const inputId = useId()
  const formId = useId()
  const cancel = () => { if (!busy.current) close() }
  const unlock = async () => {
    if (busy.current) return
    busy.current = true
    setBusy(true)
    setError(false)
    try {
      const { proof } = await call('POST dingtalk/panel/unlock', { body: { secret: secret.trim() } })
      setDingTalkPanelProof(proof)
      close()
      notify(t('ding.approvalReady'))
    } catch { setError(true) }
    finally { busy.current = false; setBusy(false) }
  }
  return <Modal open className="ding-modal" title={t('ding.unlock')} closeLabel={t('close')} initialFocusId={inputId} onClose={cancel} footer={<>
    <Button onClick={cancel} disabled={unlocking}>{t('cancel')}</Button>
    <Button form={formId} type="submit" variant="primary" disabled={unlocking || !secret.trim()}>{t('ding.unlock')}</Button>
  </>}>
    <form id={formId} className="ding-entry" onSubmit={event => { event.preventDefault(); void unlock() }}>
      <label htmlFor={inputId}>{t('ding.approvalSecret')}</label>
      <Input id={inputId} type="password" autoFocus autoComplete="off" value={secret} maxLength={128}
        onChange={event => setSecret(event.target.value)} />
      {error && <p className="dt-error" role="alert">{t('ding.error.approvalSecret')}</p>}
    </form>
  </Modal>
}

export function DingTalkPage() {
  const { call, t, navigate } = usePanel()
  const { state } = usePanelData()
  const statusPoll = usePoll(() => call('GET dingtalk/status'), [call], DINGTALK_POLL)
  const jobs = usePoll(() => call('GET memory/jobs'), [call], DINGTALK_POLL).data
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => { const timer = setTimeout(() => setQuery(search), 200); return () => clearTimeout(timer) }, [search])
  const list = usePoll(async () => {
    const directory = call('GET dingtalk/conversations')
    const search = query ? call('GET dingtalk/conversations', { query: { q: query } }) : directory
    const [all, shown] = await Promise.all([directory, search])
    return { all, shown }
  }, [call, query], DINGTALK_POLL)
  const [selection, setSelection] = useState<{ profile: string; item: Conversation }>()
  const [inspect, setInspect] = useState(false)
  const [showAccount, setShowAccount] = useState(false)
  const [showMore, setShowMore] = useState(false)
  const [unlock, setUnlock] = useState(false)
  const [directoryRequest, setDirectoryRequest] = useState<{ profile: string; state: 'loading' | 'failed' }>()
  const [entries, setEntries] = useState<Record<string, DraftEntry>>({})
  const [composers, setComposers] = useState<Record<string, ComposeEntry>>({})
  const setEntry = (id: string, value?: DraftEntry) => setEntries(current => {
    const next = { ...current }
    if (value) next[id] = value
    else delete next[id]
    return next
  })
  useOutsidePointer(showAccount, '.ding-account, .ding-account-popover', () => setShowAccount(false))
  useOutsidePointer(showMore, '.ding-chat-menu', () => setShowMore(false))
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || modalOpen()) return
      const close = showAccount ? () => setShowAccount(false) : showMore ? () => setShowMore(false) : inspect ? () => setInspect(false) : undefined
      if (!close) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [showAccount, showMore, inspect])
  const status = statusPoll.data
  const account = status?.account
  const profile = account?.profile
  const items = list.data?.all.profile === profile ? list.data?.all.items ?? [] : []
  const shown = list.data?.shown.profile === profile ? list.data?.shown.items ?? [] : []
  const selected = selection?.profile === profile && selection ? items.find(item => item.id === selection.item.id) ?? selection.item : undefined
  const connected = status?.connectionState === 'connected' && !statusPoll.error
  const directoryState = directoryRequest && directoryRequest.profile === profile ? directoryRequest.state : status?.directoryState
  const review = items.reduce((sum, item) => sum + item.pendingDraftCount, 0)
  const unread = items.reduce((sum, item) => sum + item.unreadCount, 0)
  const counts: Partial<Record<Filter, number>> = { all: unread, unread, review,
    mention: items.filter(matchesGroup.mention).length,
    group: items.filter(matchesGroup.group).reduce((sum, item) => sum + item.unreadCount, 0) }
  const visible = shown.filter(matchesGroup[filter])
  const connection = statusPoll.error ? 'disconnected' : status?.connectionState ?? 'disconnected'
  const memoryErrors = (jobs?.failed ?? 0) + (jobs?.blocked ?? 0)
  const memoryStatus = memoryErrors ? t('ding.memoryFailed', { count: memoryErrors })
    : jobs?.running || jobs?.queued ? t('ding.memoryBusy', { count: jobs?.queued ?? 0 }) : t('ding.memoryReady')
  const refresh = async () => {
    try { await call('POST dingtalk/status/refresh'); await statusPoll.reload() } catch { /* Status polling reports connectivity. */ }
  }
  const refreshDirectory = async () => {
    if (!profile) return
    setDirectoryRequest({ profile, state: 'loading' })
    try {
      await call('POST dingtalk/conversations/refresh', { body: { profile } })
      await Promise.all([list.reload(), statusPoll.reload()])
      setDirectoryRequest(undefined)
    } catch { setDirectoryRequest({ profile, state: 'failed' }) }
  }
  const select = (item: Conversation) => {
    if (!profile) return
    setShowMore(false)
    setSelection({ profile, item })
  }
  const chatKey = JSON.stringify([profile, selected?.id])
  const updateComposer = (change: SetStateAction<ComposeEntry>) => setComposers(current => ({
    ...current, [chatKey]: typeof change === 'function' ? change(current[chatKey] ?? emptyCompose) : change,
  }))
  return <div className="ding-workspace" data-chat={!!selected}>
    <nav className="ding-groups" aria-label={t('ding.groups')}>
      <h2>{t('ding.groups')}</h2>
      <div className="ding-group-scroll">
        {filters.map(value => <GroupButton key={value} icon={groupFilters[value]} label={t(`ding.filter.${value}`)}
          count={counts[value]} active={filter === value} onClick={() => setFilter(value)} />)}
        <hr className="ding-group-divider" />
        <GroupButton icon="history" label={t('ding.memoryLibrary')} active={inspect} error={memoryErrors > 0}
          count={memoryErrors} onClick={() => setInspect(!inspect)} />
      </div>
      <Button className="ding-account" aria-label={t('ding.account')} title={t('ding.account')} aria-expanded={showAccount}
        onClick={() => { setShowMore(false); setShowAccount(!showAccount) }}>
        <span className="ding-account-avatar"><DingAvatar name={account?.name ?? ''} avatarUrl={account?.avatarUrl} />
          <span className="ding-indicator" data-state={connection} /></span>
        <span className="ding-account-name">{account?.name ?? t('ding.account')}</span>
      </Button>
    </nav>
    {showAccount && <aside className="ding-account-popover" aria-label={t('ding.account')}>
      <strong>{account?.name ?? t('ding.account')}</strong>
      {account && <span>{[account.org, account.userId].filter(Boolean).join(' · ')}</span>}
      <span>{t(`ding.connection.${connection}`)}</span>
      {status?.lastEventAt && <span>{t('ding.lastEvent', { time: time(status.lastEventAt, t, true) })}</span>}
      <Button size="sm" variant="outline" onClick={() => { setShowAccount(false); void refresh() }}>{t('ding.refreshStatus')}</Button>
      <Button size="sm" onClick={() => { setShowAccount(false); setUnlock(true) }}>{t('ding.unlock')}</Button>
      <Button size="sm" onClick={() => { setShowAccount(false); navigate(settingsRoute('deployment')) }}>{t('ding.settings')}</Button>
    </aside>}
    <aside className="ding-conversations" aria-label={t('ding.conversations')}>
      <div className="ding-list-head">
        <div className="ding-directory-controls">
          <Input type="search" value={search} onChange={event => setSearch(event.target.value)} icon={<Icon name="search" />}
            aria-label={t('ding.search')} placeholder={t('ding.search')} />
          <Button className="ding-directory-refresh" size="sm" icon={<Icon name="refresh" />}
            data-loading={directoryState === 'loading'} title={t('ding.refreshDirectory')} aria-label={t('ding.refreshDirectory')}
            onClick={() => void refreshDirectory()} disabled={!connected || directoryState === 'loading'} />
        </div>
        {directoryState === 'loading' && <span className="ding-visually-hidden" role="status">{t('ding.directoryLoading')}</span>}
        {directoryState === 'failed' && <span className="ding-directory-error" role="alert">{t('ding.directoryFailed')}</span>}
        <h2>{t(`ding.filter.${filter}`)}</h2>
      </div>
      <div className="ding-list-scroll">
        {visible.length === 0 && <p className="ding-empty">{list.error ? t(failureKey(list.error)) : t('ding.noConversations')}</p>}
        {visible.map(item => <button className="ding-conversation" key={item.id} aria-current={selected?.id === item.id}
          data-pinned={item.pinned} onClick={() => select(item)}>
          <div className="ding-conversation-avatar"><DingAvatar name={item.title} group={item.kind === 'group'} avatarUrl={item.avatarUrl} memberAvatars={item.memberAvatars} />
            {item.unreadCount > 0 && <span className="ding-counter" aria-label={t('ding.unread', { count: item.unreadCount })}>{countText(item.unreadCount)}</span>}
          </div>
          <span className="ding-conversation-copy">
            <span className="ding-conversation-top"><strong title={item.title}>{item.title}</strong>
              {item.groupTag && <span className="ding-group-tag" title={item.groupTag}>{item.groupTag}</span>}
              {item.org && <span className="ding-org" title={item.org}>{t('ding.org', { name: item.org })}</span>}
              {(item.previewAt || item.updatedAt) > 0 && <time>{shortDate(item.previewAt || item.updatedAt)}</time>}</span>
            <span className="ding-conversation-bottom">
              {item.pendingDraftCount > 0 ? <span className="ding-review-label">{t('ding.reviewCount', { count: item.pendingDraftCount })}</span>
                : null}
              {item.hasMentionMe && <span className="ding-mention">{t('ding.mentioned')}</span>}
              <span className="ding-preview">{readableMarkers(t, item.preview)}</span>
              {item.muted && <span className="ding-muted-label" aria-label={t('ding.muted')} title={t('ding.muted')}><Icon name="unsubscribe" size={13} /></span>}
            </span>
          </span>
        </button>)}
      </div>
    </aside>
    {selected && account ? <Chat key={chatKey} account={account} selected={selected}
      status={status} connected={connected} inspect={inspect} setInspect={setInspect} masterId={state?.masterId}
      entries={entries} setEntry={setEntry} composer={composers[chatKey] ?? emptyCompose} setComposer={updateComposer}
      unlock={() => setUnlock(true)} showMore={showMore} setShowMore={open => { setShowAccount(false); setShowMore(open) }}
      onBack={() => { setShowMore(false); setSelection(undefined) }} onRefresh={list.reload} refreshStatus={refresh} />
      : <section className="ding-no-chat"><Icon name="message" size={28} /><p>{t('ding.select')}</p>
        {(!connected || status?.historyIncomplete) && <p>{t(status?.reason ? `ding.reason.${status.reason}`
          : connected ? 'ding.historyIncomplete' : `ding.connection.${connection}`)}</p>}
      </section>}
    {unlock && <UnlockPanel close={() => setUnlock(false)} />}
    {inspect && !selected && <Inspector close={() => setInspect(false)} />}
    <footer className="ding-status" aria-live="polite">
      <span><span className="ding-indicator" data-state={connection} />{t(`ding.connection.${connection}`)}
        {account && <span className="ding-status-account"> · {[account.name, account.org].filter(Boolean).join(' · ')}</span>}</span>
      <button type="button" className="dt-textlink" data-error={memoryErrors > 0} onClick={() => setInspect(!inspect)}>{memoryStatus}</button>
    </footer>
  </div>
}

function Chat({ account, selected, status, connected, inspect, setInspect, masterId, onBack, onRefresh, refreshStatus,
  entries, setEntry, composer, setComposer, unlock, showMore, setShowMore }: {
  account: Account; selected: Conversation; status?: DingTalkStatus; connected: boolean; inspect: boolean
  setInspect: (open: boolean) => void; masterId?: string; onBack: () => void; onRefresh: () => Promise<void>
  refreshStatus: () => Promise<void>
  entries: Record<string, DraftEntry>; setEntry: (id: string, entry?: DraftEntry) => void
  composer: ComposeEntry; setComposer: (change: SetStateAction<ComposeEntry>) => void
  unlock: () => void; showMore: boolean; setShowMore: (open: boolean) => void
}) {
  const { t, call, notify, openSession } = usePanel()
  const { id } = selected
  const { profile } = account
  const response = usePoll(() => call('GET dingtalk/conversations/:id/messages', { id, query: { profile } }), [call, id, profile], DINGTALK_POLL)
  const page = response.data
  const unreadCount = selected.unreadCount
  useEffect(() => {
    if (unreadCount) void call('POST dingtalk/conversations/:id/mark', { id, body: { profile } }).then(onRefresh, () => {})
  }, [call, id, profile, unreadCount, onRefresh])
  const [older, setOlder] = useState<ChatMessage[]>([])
  const [before, setBefore] = useState<number | null>()
  const [loading, setLoading] = useState(false)
  const [historyState, setHistoryState] = useState<'loading' | 'failed'>()
  const historyOpened = useRef(false)
  const setQuote = (quote: ChatMessage) => setComposer(current => current.attempt === 'sending' || current.attempt === 'delivery_unknown'
    ? current : { ...current, quote, clientId: '', attempt: undefined })
  const [undo, setUndo] = useState<{ id: string; revision: number; expiresAt: number }>()
  const [highlight, setHighlight] = useState('')
  const [newBelow, setNewBelow] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const preserve = useRef<number>(0)
  const reviewIndex = useRef(0)
  const earlier = before !== undefined ? before : page?.earlierCursor
  const latestActivity = `${page?.messages.at(-1)?.id ?? ''}|${page?.drafts.at(-1)?.id ?? ''}`
  const refresh = async () => { await Promise.all([response.reload(), onRefresh()]) }
  const refreshHistory = async (onlyIfEmpty: boolean) => {
    if (!onlyIfEmpty || !page?.messages.length) setHistoryState('loading')
    try {
      await call('POST dingtalk/conversations/:id/messages/refresh', { id, body: { profile, onlyIfEmpty } })
      await refresh()
      setHistoryState(undefined)
    } catch { setHistoryState('failed') }
  }
  useEffect(() => {
    if (!connected || !page || historyOpened.current) return
    historyOpened.current = true
    void refreshHistory(true)
  }, [connected, page])
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(undefined), Math.max(0, undo.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [undo])
  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(''), 1400)
    return () => clearTimeout(timer)
  }, [highlight])
  useLayoutEffect(() => {
    const feed = scroller.current
    if (!feed) return
    if (preserve.current > 0) { feed.scrollTop += feed.scrollHeight - preserve.current; preserve.current = 0 }
    else if (follow.current) feed.scrollTop = feed.scrollHeight
    else setNewBelow(true)
  }, [latestActivity, older])
  useEffect(() => {
    const feed = scroller.current
    if (!feed || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (follow.current) feed.scrollTop = feed.scrollHeight
    })
    observer.observe(feed)
    return () => observer.disconnect()
  }, [])
  const jump = (target: string, type: 'message' | 'draft') => {
    const node = Array.from(scroller.current?.querySelectorAll<HTMLElement>(`[data-${type}-id]`) ?? [])
      .find(item => item.dataset[type === 'message' ? 'messageId' : 'draftId'] === target)
    node?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    if (node) setHighlight(target)
  }
  const loadEarlier = async () => {
    if (!earlier || loading) return
    setLoading(true)
    try {
      const previous = await call('GET dingtalk/conversations/:id/messages', { id, query: { profile, before: earlier } })
      preserve.current = scroller.current?.scrollHeight ?? 0
      setOlder(current => [...previous.messages, ...current])
      setBefore(previous.earlierCursor)
    } catch (error) { notify(t(failureKey(error))) }
    finally { setLoading(false) }
  }
  const messages = [...new Map([...older, ...page?.messages ?? []].map(message => [message.id, message])).values()]
  const byId = new Map(messages.map(message => [message.id, message]))
  const drafts = page?.drafts ?? []
  const pending = drafts.filter(reviewable)
  const visibleDrafts = new Map<string, Draft[]>()
  for (const draft of drafts) {
    const group = visibleDrafts.get(draft.replyTo) ?? []
    group.push(draft)
    visibleDrafts.set(draft.replyTo, group)
  }
  const draftCard = (draft: Draft) => <div className="ding-draft-row" key={`draft-${draft.id}`}>
    <DraftCard draft={draft} profile={profile} connected={connected} refresh={refresh}
    source={byId.get(draft.replyTo)} jump={() => jump(draft.replyTo, 'message')} highlighted={highlight === draft.id}
    entry={entries[draft.id]} setEntry={value => setEntry(draft.id, value)} unlock={unlock}
    historyIncomplete={!!status?.historyIncomplete || status?.reason === 'catchup_failed'}
      showMemory={() => setInspect(true)} dismiss={value => setUndo({ ...value, id: draft.id })} />
    <span className="ding-draft-profile"><DingAvatar name={account.name} avatarUrl={account.avatarUrl} /><small>AI</small></span>
  </div>
  const restore = async () => {
    if (!undo) return
    setUndo(undefined)
    try { await call('POST dingtalk/drafts/:id/restore', { id: undo.id, body: { profile, revision: undo.revision } }) }
    catch (error) { notify(t(failureKey(error))) }
    finally { await refresh() }
  }
  const timeline = messages.flatMap((message, index) => {
    const previous = messages[index - 1]
    const separator = !previous || message.at - previous.at > 300_000 ||
      new Date(message.at).toDateString() !== new Date(previous.at).toDateString()
    return [<Fragment key={`message-${message.id}`}>
      {separator && <time className="ding-date">{time(message.at, t, true)}</time>}
      <article className="ding-message" data-own={message.own} data-message-id={message.id} data-highlight={highlight === message.id}>
        {!message.own && (message.displayOnly ? <DingAvatar name={message.sender} avatarUrl={message.senderAvatarUrl} /> :
          <button className="ding-avatar-button" type="button" aria-label={t('ding.person', { name: message.sender })}
            onClick={() => setInspect(true)}><DingAvatar name={message.sender} avatarUrl={message.senderAvatarUrl} /></button>)}
        <div className="ding-message-copy">
          {!message.own && selected.kind === 'group' && <span className="ding-sender">{message.sender}</span>}
          <div className="ding-bubble">
            {message.replyTo && <button type="button" className="ding-quote" onClick={() => jump(message.replyTo!, 'message')}>
              {byId.get(message.replyTo)?.text || t('ding.reference')}</button>}
            <p>{linkify(readableMarkers(t, message.text)).map((part, index) => part.kind === 'link'
              ? <a key={index} href={part.url} target="_blank" rel="noopener noreferrer">{part.url}</a> : <Fragment key={index}>{part.text}</Fragment>)}</p>
          </div>
          {message.own && (message.draftId || message.aiSent || message.readState) &&
            <div className="ding-bubble-foot">
              {(message.draftId || message.aiSent) && <small className="ding-ai-tag">{t(message.edited ? 'ding.editedSent' : 'ding.reviewedSent')}</small>}
              {message.readState && <small>{t(`ding.read.${message.readState}`)}</small>}
            </div>}
          {!message.own && !message.displayOnly && <button type="button" className="dt-textlink ding-reply" onClick={() => setQuote(message)}>{t('ding.reply')}</button>}
        </div>
        {message.own && <DingAvatar name={account.name} avatarUrl={message.senderAvatarUrl ?? account.avatarUrl} />}

      </article>
    </Fragment>, ...(visibleDrafts.get(message.id) ?? []).map(draftCard)]
  })
  timeline.push(...drafts.filter(draft => !byId.has(draft.replyTo)).map(draftCard))
  return <>
    <section className="ding-chat" aria-label={selected.title}>
      <header className="ding-chat-head">
        <Button className="ding-back" size="sm" icon={<Icon name="chevron-left" />} aria-label={t('ding.back')} title={t('ding.back')} onClick={onBack} />
        <DingAvatar name={selected.title} group={selected.kind === 'group'} avatarUrl={selected.avatarUrl} memberAvatars={selected.memberAvatars} />
        <div className="ding-chat-title">
          <strong title={selected.title}>{selected.title}</strong>
          {(selected.org || selected.members !== undefined) && <small title={selected.org}>{[selected.org,
            selected.members === undefined ? '' : t('ding.members', { count: selected.members })].filter(Boolean).join(' · ')}</small>}
        </div>
        <div className="ding-chat-actions">
          {pending.length > 0 && <Button size="sm" className="ding-review-jump" icon={<Icon name="review" />}
            aria-label={t('ding.jumpReview', { count: pending.length })} title={t('ding.jumpReview', { count: pending.length })}
            onClick={() => { jump(pending[reviewIndex.current++ % pending.length]!.id, 'draft') }}>{countText(pending.length)}</Button>}
          <Button size="sm" icon={<Icon name="history" />} aria-label={t('ding.memory')} title={t('ding.memory')}
            aria-expanded={inspect} onClick={() => setInspect(!inspect)} />
          {masterId && <Button size="sm" icon={<Icon name="session" />} aria-label={t('openMaster')} title={t('openMaster')}
            onClick={() => void openSession(masterId).catch(error => notify(t(failureKey(error))))} />}
          <details className="ding-chat-menu" open={showMore}>
            <summary title={t('ding.more')} aria-label={t('ding.more')} aria-expanded={showMore}
              onClick={event => { event.preventDefault(); setShowMore(!showMore) }}><Icon name="more" /></summary>
            <div onClick={() => setShowMore(false)}>
              <Button size="sm" onClick={() => void call('POST dingtalk/conversations/:id/mark', { id, body: { profile, pinned: !selected.pinned, read: false } })
                .then(onRefresh, error => notify(t(failureKey(error))))}>{t(selected.pinned ? 'ding.unpin' : 'ding.pin')}</Button>
              <Button size="sm" disabled={historyState === 'loading'}
                onClick={() => { historyOpened.current = true; void refreshHistory(false) }}>{t('ding.refreshChat')}</Button>
            </div>
          </details>
        </div>
      </header>
      {(!connected || status?.historyIncomplete || status?.reason === 'catchup_failed' || response.error) && <div className="ding-banner" role="status">
        {t(status?.reason ? `ding.reason.${status.reason}` : connected && status?.historyIncomplete ? 'ding.historyIncomplete' : 'ding.error.offline')}
        <Button size="sm" onClick={() => void refreshStatus()}>{t('ding.refreshStatus')}</Button>
      </div>}
      {historyState === 'loading' && <div className="ding-banner" role="status">{t('ding.historyLoading')}</div>}
      {historyState === 'failed' && <div className="ding-banner" role="alert">{t('ding.historyFailed')}
        <Button size="sm" onClick={() => void refreshHistory(false)}>{t('retry')}</Button></div>}
      <div className="ding-feed" ref={scroller} onScroll={event => {
        const node = event.currentTarget
        follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120
        if (follow.current) setNewBelow(false)
      }}>
        {earlier && <Button className="ding-older" size="sm" onClick={() => void loadEarlier()} disabled={loading}>{t('ding.earlier')}</Button>}
        {!messages.length && !drafts.length && !historyState && <p className="ding-empty">{t(page ? 'ding.noMessages' : 'loading')}</p>}
        {timeline}
      </div>
      {newBelow && <Button className="ding-latest" size="sm" variant="outline" onClick={() => {
        if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
        setNewBelow(false)
      }}>{t('ding.latest')}</Button>}
      <Composer profile={profile} conversation={selected} connected={connected} entry={composer} setEntry={setComposer} refresh={refresh} unlock={unlock}
        reported={page?.manualSends ?? []} />
      {undo && <div className="ding-undo" role="status">{t('ding.dismissed')}
        <Button size="sm" variant="outline" onClick={() => void restore()}>{t('ding.undo')}</Button></div>}
    </section>
    {inspect && <Inspector profile={profile} conversation={id} title={selected.title} close={() => setInspect(false)} />}
  </>
}

function DraftCard({ draft, profile, connected, refresh, source, jump, highlighted, showMemory, dismiss,
  entry, setEntry, unlock, historyIncomplete }: {
  draft: Draft; profile: string; connected: boolean; refresh: () => Promise<void>; source?: ChatMessage
  entry?: DraftEntry; setEntry: (value?: DraftEntry) => void; unlock: () => void; historyIncomplete: boolean
  jump: () => void; highlighted: boolean; showMemory: () => void; dismiss: (value: { revision: number; expiresAt: number }) => void
}) {
  const { t, call } = usePanel()
  const entryId = useId()
  const [confirm, setConfirm] = useState<'stale' | 'close' | 'discard'>()
  const [error, setError] = useState<ReturnType<typeof failureKey>>()
  const [busy, setBusy] = useState(false)
  const [sendState, setSendState] = useState<SendState>()
  const running = useRef(false)
  const stale = draft.staleNewMsgCount > 0
  const changedRevision = entry !== undefined && entry.revision !== draft.revision
  const visible = sendState === 'delivery_unknown' ? sendState : draft.state
  const available = reviewable({ ...draft, state: visible })
  const payload = { profile, revision: entry?.revision ?? draft.revision }
  const start = (mode: 'edit' | 'correct') => {
    const original = mode === 'edit' ? draft.originalText : ''
    const initial = mode === 'edit' ? draft.submittedText ?? draft.text : ''
    setEntry({ mode, revision: draft.revision, original, initial, value: initial })
    setError(undefined)
  }
  const working = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(undefined)
    try { await action() } catch (failure) {
      if (failureKey(failure) === 'ding.error.approvalRequired') unlock()
      else setError(failureKey(failure))
      if (failure instanceof ApiError && failure.details.dingtalkCode === 'stale') setConfirm('stale')
    } finally {
      await refresh()
      running.current = false
      setBusy(false)
    }
  }
  const send = (force = false) => {
    if (busy || !connected || changedRevision || entry?.mode === 'correct') return
    if ((stale || historyIncomplete) && !force) { setConfirm('stale'); return }
    void working(async () => {
      const body = { ...payload, ...(entry?.mode === 'edit' ? { text: entry.value } : {}), forceSendIfStale: force }
      const { grant } = await call('POST dingtalk/drafts/:id/approval', { id: draft.id, body })
      const result = await call('POST dingtalk/drafts/:id/send', { id: draft.id, body: { ...body, grant } })
      setSendState(result.state)
      if (result.state === 'sent') setEntry(undefined)
    })
  }
  const correction = () => {
    if (entry?.mode !== 'correct' || !entry.value.trim() || changedRevision) return
    void working(async () => {
      await call('POST dingtalk/drafts/:id/correct', { id: draft.id, body: { ...payload, correctionFeedback: entry.value } })
      setEntry(undefined)
    })
  }
  const dirty = !!entry && entry.value !== entry.initial
  const cancel = () => { if (dirty) setConfirm('discard'); else setEntry(undefined) }
  const close = (force = false) => {
    if (!force && dirty) { setConfirm('close'); return }
    void working(async () => {
      dismiss(await call('POST dingtalk/drafts/:id/dismiss', { id: draft.id, body: payload }))
      setEntry(undefined)
    })
  }
  const closeAvailable = available || ['generating', 'generation_failed', 'regenerating', 'deferred'].includes(visible)
  const invalidEdit = entry?.mode === 'edit' && !entry.value.trim()
  return <article className="ding-draft" data-draft-id={draft.id} data-state={visible} data-highlight={highlighted}
    onKeyDown={event => {
      if (modalOpen()) return
      if (event.key === 'Escape' && entry && !busy) { event.stopPropagation(); cancel() }
      if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && (event.metaKey || event.ctrlKey) && available && !invalidEdit) {
        event.preventDefault()
        if (entry?.mode === 'correct') correction()
        else if (visible !== 'ask_owner') send()
      }
    }}>
    <header><span><Icon name="review" />{t('ding.draft')}</span><Tag tone={available ? 'warning' : visible === 'delivery_unknown' ? 'danger' : 'neutral'}>
      {t(`ding.state.${visible}`)}</Tag><time>{time(draft.at, t)}</time></header>
    <button type="button" className="ding-quote" onClick={jump}>{source ? `${source.sender} · ${readableMarkers(t, source.text)}` : t('ding.reference')}</button>
    {entry?.mode !== 'edit' && draft.text && <p className="ding-draft-text">{draft.submittedText ?? draft.text}</p>}
    {draft.memory?.sources.length ? <button type="button" className="dt-textlink ding-memory-link" title={[...draft.memory.sources, ...draft.memory.sourceIds].join(', ')} onClick={showMemory}>
      {t('ding.memoryUsed', { count: draft.memory.sources.length, version: draft.memory.version })}</button> : null}
    {draft.jobId && <button type="button" className="dt-textlink ding-memory-link" onClick={showMemory}>{t('ding.memoryActivity')}</button>}
    {stale && available && <div className="ding-banner">
      <span>{t(draft.staleNewMsgCount === 1 ? 'ding.staleOne' : 'ding.staleCount', { count: draft.staleNewMsgCount })}</span>
      {!entry && <Button size="sm" disabled={busy} onClick={() => void working(async () => {
        await call('POST dingtalk/drafts/:id/regenerate', { id: draft.id, body: payload })
      })}>{t('ding.regenerate')}</Button>}
    </div>}
    {visible === 'send_failed' && <p className="dt-error" role="alert">{t('ding.sendFailed')}</p>}
    {visible === 'delivery_unknown' && <p className="dt-error" role="alert">{t('ding.sendUnknown')}</p>}
    {(error || changedRevision) && <p className="dt-error" role="alert">{t(error ?? 'ding.error.conflict')}</p>}
    {entry ? <div className="ding-entry">
      <label htmlFor={entryId}>{t(entry.mode === 'edit' ? 'ding.editText' : 'ding.feedback')}</label>
      <textarea id={entryId} className="dt-textarea" autoFocus rows={3} value={entry.value} maxLength={24_000}
        onChange={event => setEntry({ ...entry, value: event.target.value })} />
      <div className="ding-draft-actions">
        {entry.mode === 'edit' ? <>
          <Button variant="primary" size="sm" disabled={!connected || busy || !available || changedRevision || invalidEdit}
            title={!connected ? t('ding.error.offline') : undefined} onClick={() => send()}>{t('ding.sendEdited')}</Button>
          <Button size="sm" disabled={busy || entry.value === entry.original} onClick={() => setEntry({ ...entry, value: entry.original })}>{t('ding.revert')}</Button>
        </> : <Button variant="primary" size="sm" disabled={busy || changedRevision || !entry.value.trim() || !available}
          onClick={correction}>{t('ding.submitCorrection')}</Button>}
        <Button size="sm" disabled={busy} onClick={cancel}>{t('cancel')}</Button>
        {closeAvailable && <Button size="sm" disabled={busy || changedRevision} onClick={() => close()}>{t('close')}</Button>}
      </div>
    </div> : available ? <div className="ding-draft-actions">
      <Button size="sm" variant="primary" disabled={!connected || busy || visible === 'ask_owner'} title={!connected ? t('ding.error.offline') : undefined} onClick={() => send()}>
        {t(busy ? 'ding.state.sending' : visible === 'send_failed' ? 'ding.retrySend' : 'ding.send')}</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => start('edit')}>{t('ding.edit')}</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => start('correct')}>{t('ding.correct')}</Button>
      <Button size="sm" disabled={busy} onClick={() => close()}>{t('close')}</Button>
    </div> : <div className="ding-draft-actions">
      {visible === 'generation_failed' && <Button size="sm" variant="outline" disabled={busy} onClick={() => void working(async () => {
        await call('POST dingtalk/drafts/:id/regenerate', { id: draft.id, body: payload })
      })}>{t('ding.regenerate')}</Button>}
      {closeAvailable && <Button size="sm" disabled={busy} onClick={() => close()}>{t('close')}</Button>}
    </div>}
    <Modal open={!!confirm} title={t(confirm === 'close' ? 'ding.confirmClose' : confirm === 'discard' ? 'ding.confirmDiscard'
      : historyIncomplete ? 'ding.confirmIncomplete' : 'ding.confirmStale')} closeLabel={t('close')}
      onClose={() => setConfirm(undefined)} footer={<>
        <Button onClick={() => setConfirm(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" onClick={() => {
          setConfirm(undefined)
          if (confirm === 'close') close(true)
          else if (confirm === 'discard') setEntry(undefined)
          else send(true)
        }}>{t('confirm')}</Button>
      </>} />
  </article>
}

function Composer({ profile, conversation, connected, entry, setEntry, refresh, reported, unlock }: {
  profile: string; conversation: Conversation; connected: boolean; entry: ComposeEntry; setEntry: (change: SetStateAction<ComposeEntry>) => void
  refresh: () => Promise<void>; reported: { clientMsgId: string; state: SendState }[]; unlock: () => void
}) {
  const { t, call } = usePanel()
  const { id, kind, peerId } = conversation
  const { text, clientId, attempt, quote } = entry
  const [error, setError] = useState<ReturnType<typeof failureKey>>()
  const [resetting, setResetting] = useState(false)
  const busy = useRef(false)
  const state = attempt === undefined || attempt === 'sending' ? attempt : reported.find(item => item.clientMsgId === clientId)?.state ?? attempt
  const replyToMsgId = quote?.conversation === id && !quote.displayOnly && quote.id.trim() ? quote.id : undefined
  const needsPeer = kind === 'dm' && !peerId?.trim() && !replyToMsgId
  const peerError = error === 'ding.error.peerIdRequired'
  const blockedForPeer = needsPeer || peerError
  const disabled = !connected || blockedForPeer || !text.trim() || state === 'sending' || state === 'delivery_unknown'
  useEffect(() => {
    setError(current => current === 'ding.error.peerIdRequired' ? undefined : current)
  }, [peerId, replyToMsgId])
  const send = async () => {
    if (disabled || busy.current) return
    busy.current = true
    setError(undefined)
    const requestId = clientId || crypto.randomUUID()
    setEntry({ ...entry, clientId: requestId, attempt: 'sending' })
    let submitted = false
    try {
      const body = { profile, text, clientMsgId: requestId, replyToMsgId }
      const { grant } = await call('POST dingtalk/conversations/:id/approval', { id, body })
      submitted = true
      const result = await call('POST dingtalk/conversations/:id/send', { id, body: { ...body, grant } })
      setEntry(result.state === 'sent' ? emptyCompose : { ...entry, clientId: requestId, attempt: result.state })
    } catch (error) {
      const key = failureKey(error)
      if (key === 'ding.error.approvalRequired') {
        setEntry({ ...entry, clientId: requestId, attempt: undefined })
        unlock()
      } else if (key === 'ding.error.peerIdRequired') {
        setEntry({ ...entry, clientId: requestId, attempt: undefined })
        setError(key)
      } else {
        const definite = !submitted || (error instanceof ApiError && [400, 403, 404, 409, 503].includes(error.status))
        setEntry({ ...entry, clientId: requestId, attempt: definite ? 'send_failed' : 'delivery_unknown' })
        setError(key)
      }
    } finally { await refresh(); busy.current = false }
  }
  return <form className="ding-composer" onSubmit={event => { event.preventDefault(); void send() }}>
    {blockedForPeer && <div className="ding-banner" role={peerError ? 'alert' : 'status'}>
      <strong>{t('ding.peerIdRequiredTitle')}</strong><span>{t('ding.error.peerIdRequired')}</span>
    </div>}
    {quote && <div className="ding-compose-quote"><span>{quote.sender} · {quote.text}</span><Button size="sm" title={t('close')}
      aria-label={t('close')} icon={<Icon name="close" />} disabled={state === 'sending' || state === 'delivery_unknown'}
      onClick={() => setEntry({ ...entry, clientId: '', attempt: undefined, quote: undefined })} /></div>}
    <div className="ding-compose-box">
    <textarea className="dt-textarea" rows={2} aria-label={t('ding.compose')} placeholder={t('ding.composeTo', { name: conversation.title })} value={text}
      maxLength={24_000} readOnly={state === 'sending' || state === 'delivery_unknown'} onChange={event => {
        setEntry({ ...entry, text: event.target.value, clientId: '', attempt: undefined })
      }} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void send() }
      }} />
    <div className="ding-compose-foot">
      <small>{(!connected || !blockedForPeer) && t('ding.composeHint')}</small>
      <Button disabled={disabled} type="submit" size="sm" variant="primary" title={!connected ? t('ding.error.offline') : blockedForPeer ? t('ding.peerIdRequiredTitle') : undefined}>{t(state === 'send_failed' ? 'ding.retrySend'
        : state === 'sending' ? 'ding.state.sending' : 'ding.manualSend')}</Button>
    </div>
    </div>
    {((error && !peerError) || state === 'send_failed' || state === 'delivery_unknown') && <p className="dt-error" role="alert">
      {t(state === 'delivery_unknown' ? 'ding.sendUnknown' : error ?? 'ding.sendFailed')}
      {state === 'delivery_unknown' && <Button size="sm" onClick={() => setResetting(true)}>{t('ding.newMessage')}</Button>}
    </p>}
    {!clientId && reported.some(item => item.state === 'delivery_unknown') && <p className="dt-error" role="status">{t('ding.earlierUnknown')}</p>}
    <Modal open={resetting} title={t('ding.confirmNewMessage')} closeLabel={t('close')} onClose={() => setResetting(false)} footer={<>
      <Button onClick={() => setResetting(false)}>{t('cancel')}</Button>
      <Button variant="primary" onClick={() => {
        setResetting(false); setEntry(emptyCompose); setError(undefined)
      }}>{t('confirm')}</Button>
    </>} />
  </form>
}

const files = ['people', 'memory', 'notes'] as const
function Inspector({ profile, conversation, title, close }: { profile?: string; conversation?: string; title?: string; close: () => void }) {
  const { t, call, notify } = usePanel()
  const [file, setFile] = useState<typeof files[number]>('people')
  const [note, setNote] = useState<string>()
  const [retrying, setRetrying] = useState<string>()
  const poll = usePoll(() => profile && conversation ? call('GET memory/overview', { query: { profile, conversation } }) : Promise.resolve(undefined), [call, profile, conversation], DINGTALK_POLL)
  const value = poll.data
  const jobs = value?.jobs ?? []
  const chosen = value?.notes.find(item => item.path === note) ?? value?.notes[0]
  const content = file === 'people' ? value?.peopleMd : file === 'memory' ? value?.memoryMd : chosen?.content
  const retry = async (job: JobView) => {
    if (retrying || !profile) return
    setRetrying(job.id)
    try { await call('POST memory/jobs/:id/retry', { id: job.id, body: { profile } }); await poll.reload() }
    catch (error) { notify(t(failureKey(error))) }
    finally { setRetrying(undefined) }
  }
  const retryProjection = async ({ id }: ProjectionIssue) => {
    if (retrying || !profile || !conversation) return
    setRetrying(id)
    try { await call('POST memory/projections/:id/retry', { id, body: { profile, conversation } }); await poll.reload() }
    catch (error) { notify(t(failureKey(error))) }
    finally { setRetrying(undefined) }
  }
  return <><button type="button" className="ding-inspector-mask" aria-label={t('ding.closeInspector')} onClick={close} />
    <aside className="ding-inspector" aria-label={t('ding.memory')}>
    <header><div><strong>{t('ding.memory')}</strong><small>{title}</small></div>
      <Button size="sm" disabled={!profile} icon={<Icon name="refresh" />} aria-label={t('ding.refreshMemory')} title={t('ding.refreshMemory')} onClick={() => void poll.reload()} />
      <Button size="sm" icon={<Icon name="close" />} aria-label={t('close')} onClick={close} />
    </header>
    {!profile ? <p className="ding-empty">{t('ding.selectMemory')}</p> : <div className="ding-inspector-body">
      {value && <p className="ding-path" title={value.baseDir}>{value.baseDir}</p>}
      <div className="ding-filters">{files.map(item => <Pill key={item} active={item === file} onClick={() => setFile(item)}>{t(`ding.file.${item}`)}</Pill>)}</div>
      {file === 'notes' && value?.notes.length ? <select className="dt-select" value={chosen?.path} aria-label={t('ding.file.notes')}
        onChange={event => setNote(event.target.value)}>
        {value.notes.map(item => <option key={item.path} value={item.path}>{item.path.split('/').at(-1)}</option>)}
      </select> : null}
      {poll.error ? <p className="dt-error" role="alert">{t(failureKey(poll.error))}</p> : <section className="ding-file">
        {content ? <MarkdownLite text={content} /> : <p className="dt-hint">{t(value ? 'ding.noMemory' : 'loading')}</p>}
      </section>}
      <section className="ding-jobs">
        <h3>{t('ding.memoryActivity')}</h3>
        {value && <p className="dt-hint">{t('ding.memoryVersion', { version: value.version })}</p>}
        {!!value?.projections?.length && <ul>
          {value.projections.map(issue => <li key={JSON.stringify([issue.id, issue.path])}><div>
            <strong>{issue.path}</strong><small>{t(`ding.projection.${issue.error}`)}</small>
          </div><Button size="sm" variant="outline" disabled={!!retrying} onClick={() => void retryProjection(issue)}>
            {t('ding.retryProjection')}</Button></li>)}
        </ul>}
        {!jobs.length ? <p className="dt-hint">{t('ding.noJobs')}</p> : <ul>
          {jobs.map(job => <li key={job.id}><div><strong>{t(`ding.job.${job.kind}`)}</strong><small>{time(job.at, t, true)}</small></div>
            <Tag tone={job.state === 'failed' || job.state === 'blocked' ? 'danger' : job.state === 'committed' ? 'success' : 'neutral'}>{t(`ding.jobState.${job.state}`)}</Tag>
            {job.state === 'failed' && <Button size="sm" variant="outline" disabled={!!retrying} onClick={() => void retry(job)}>{t('ding.retryJob')}</Button>}
          </li>)}
        </ul>}
      </section>
    </div>}
  </aside></>
}
