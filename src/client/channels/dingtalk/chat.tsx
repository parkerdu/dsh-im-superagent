import { Fragment, useEffect, useLayoutEffect, useRef, useState, type SetStateAction } from 'react'
import type { Account, ChatMessage, Conversation, Draft } from '../../../im-core/types.ts'
import { usePoll } from '../../api.ts'
import { Button, Icon } from '../../controls.tsx'
import { ImAvatar } from '../../ding-avatar.tsx'
import { Composer, type ComposeEntry } from '../../im/composer.tsx'
import { DraftCard, type DraftEntry } from '../../im/draft-card.tsx'
import { Glyph } from '../../im/glyph.tsx'
import type { Panes } from '../../im/panes.tsx'
import { DINGTALK_POLL, failureKey, reviewable, time } from '../../im/shared.tsx'
import { consumeDraftTraceReturn } from '../../im/return-anchor.ts'
import { isFramelessMessage, MessageBody, QuoteBar } from '../../im/message-render.tsx'
import { usePanel } from '../../provider.tsx'
import type { Panel, Policy } from './policy.ts'
import { ChatActions } from './chat-actions.tsx'

export function Chat({ account, selected, policy, panes, panel, toggle, pendingCount, active, preview, marks, setMarks, anchor, clearAnchor, onAnchor, onBack, onRefresh, refreshStatus,
  entries, setEntry, composer, setComposer, showMore, setShowMore }: {
  account: Account; selected: Conversation; policy: Policy; panes: Panes; active: boolean; pendingCount: number
  preview: boolean; marks: string[]; setMarks: (value: string[]) => void
  panel: Panel; toggle: (panel: Panel) => void; anchor?: { message: string }; clearAnchor: () => void; onAnchor: (message: string) => void
  onBack: () => void; onRefresh: () => Promise<void>
  refreshStatus: () => Promise<void>
  entries: Record<string, DraftEntry>; setEntry: (id: string, entry?: DraftEntry) => void
  composer: ComposeEntry; setComposer: (change: SetStateAction<ComposeEntry>) => void
  showMore: boolean; setShowMore: (open: boolean) => void
}) {
  const { t, call, notify, navigate } = usePanel()
  const status = policy.channel
  const connected = status?.connectionState === 'connected' && !policy.error
  const { id } = selected
  const { profile } = account
  const response = usePoll(() => call('GET dingtalk/conversations/:id/messages', { id, query: { profile } }), [call, id, profile], DINGTALK_POLL)
  const page = response.data
  const unreadCount = selected.unreadCount
  useEffect(() => {
    if (active && !preview && unreadCount) void call('POST dingtalk/conversations/:id/mark', { id, body: { profile } }).then(onRefresh, () => {})
  }, [active, preview, call, id, profile, unreadCount, onRefresh])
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
  const refresh = async () => { await Promise.all([response.reload(), onRefresh(), policy.reload()]) }
  const refreshHistory = async (onlyIfEmpty: boolean) => {
    if (!onlyIfEmpty || !page?.messages.length) setHistoryState('loading')
    try {
      await call('POST dingtalk/conversations/:id/messages/refresh', { id, body: { profile, onlyIfEmpty } })
      await refresh()
      setHistoryState(undefined)
    } catch { setHistoryState('failed') }
  }
  useEffect(() => {
    if (!active || preview || !connected || !page || historyOpened.current) return
    historyOpened.current = true
    void refreshHistory(true)
  }, [active, preview, connected, page])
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
    } catch (error) { clearAnchor(); notify(t(failureKey(error))) }
    finally { setLoading(false) }
  }
  const messages = [...new Map([...older, ...page?.messages ?? []].map(message => [message.id, message])).values()]
  const byId = new Map(messages.map(message => [message.id, message]))

  useEffect(() => {
    if (!active || !page) return
    const targetDraft = consumeDraftTraceReturn(profile, id)
    if (targetDraft) jump(targetDraft, 'draft')
  }, [active, page, profile, id])
  useEffect(() => {
    if (!active || !anchor || !page || loading) return
    if (byId.has(anchor.message)) { jump(anchor.message, 'message'); clearAnchor() }
    else if (earlier) void loadEarlier()
    else { notify('未找到原消息'); clearAnchor() }
  }, [active, anchor, page, earlier, loading])
  const memory = () => navigate({ page: 'memory' })
  const drafts = [...page?.drafts ?? []]
  for (const d of policy.replies) {
    if (d.conversation === id && d.state === 'replied_externally' && !drafts.some(item => item.id === d.id)) drafts.push(d)
  }
  const blocked = policy.settings?.blocked.some(item => item.id === id)
  const canSend = active && policy.canSend && !response.error && !blocked
  const lockReason = policy.mode === 'drill' ? '安全演练禁止外发' : blocked ? '已屏蔽此号' : undefined
  const pending = drafts.filter(reviewable)
  const visibleDrafts = new Map<string, Draft[]>()
  for (const draft of drafts) {
    const group = visibleDrafts.get(draft.replyTo) ?? []
    group.push(draft)
    visibleDrafts.set(draft.replyTo, group)
  }
  const draftCard = (draft: Draft) => <div className="ding-draft-row dt-draft-wrap" key={`draft-${draft.id}`}>
    <DraftCard draft={draft} profile={profile} connected={canSend} lockReason={lockReason} refresh={refresh}
      source={byId.get(draft.replyTo)} jump={() => {
        if (byId.has(draft.replyTo)) jump(draft.replyTo, 'message')
        else onAnchor(draft.replyTo)
      }} highlighted={highlight === draft.id}
      entry={entries[draft.id]} setEntry={value => setEntry(draft.id, value)}
      historyIncomplete={!!status?.historyIncomplete || status?.reason === 'catchup_failed'}
      showMemory={memory} dismiss={value => setUndo({ ...value, id: draft.id })} />
    <span className="dt-draft-av"><ImAvatar name={account.name} avatarUrl={account.avatarUrl} /><small className="dt-ai-badge">AI</small></span>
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
      {separator && <time className="dt-date-sep">{time(message.at, t, true)}</time>}
      <article className={'ding-message dt-msg' + (message.own ? ' own' : '')} data-msg-id={message.id} data-own={message.own} data-message-id={message.id} data-highlight={highlight === message.id}>
        {!message.own && (message.displayOnly ? <ImAvatar name={message.sender} avatarUrl={message.senderAvatarUrl} /> :
          <button className="ding-avatar-button" type="button" aria-label={t('ding.person', { name: message.sender })}
            onClick={memory}><ImAvatar name={message.sender} avatarUrl={message.senderAvatarUrl} /></button>)}
        <div className="dt-msg-col">
          {!message.own && selected.kind === 'group' && <span className="dt-sender-name">{message.sender}</span>}
          <div className={'dt-bubble' + (isFramelessMessage(message) ? ' media-only' : '')}>
            {message.replyTo && <QuoteBar message={message} quoted={byId.get(message.replyTo)} t={t} onJump={() => jump(message.replyTo!, 'message')} />}
            <MessageBody message={message} />
          </div>
          {message.own && (message.draftId || message.aiSent || message.readState) &&
            <div className="ding-bubble-foot dt-own-meta">
              {(message.draftId || message.aiSent) && <small className="dt-ai-pill">{t(message.edited ? 'ding.editedSent' : 'ding.reviewedSent')}</small>}
              {message.readState && <small className="dt-read-txt">{t(`ding.read.${message.readState}`)}</small>}
            </div>}
          {!message.own && !message.displayOnly && <button type="button" className="dt-textlink ding-reply" onClick={() => setQuote(message)}>{t('ding.reply')}</button>}
        </div>
        {message.own && <ImAvatar name={account.name} avatarUrl={message.senderAvatarUrl ?? account.avatarUrl} />}

      </article>
    </Fragment>, ...(visibleDrafts.get(message.id) ?? []).map(draftCard)]
  })

  // The first page holds all open drafts, including those whose anchors precede that page.
  timeline.push(...drafts.filter(d => !byId.has(d.replyTo) && d.state !== 'replied_externally').map(draftCard))
  return <section className="ding-chat dt-chat" aria-label={selected.title}>
      <header className="ding-chat-head dt-chat-head">
        <button className="ding-back im-chip" onClick={onBack}><Glyph name="back" />返回</button>
        <ImAvatar name={selected.title} group={selected.kind === 'group'} avatarUrl={selected.avatarUrl} memberAvatars={selected.memberAvatars} />
        <div className="dt-chat-title">
          <strong title={selected.title}>{selected.title}{selected.kind === 'group' && selected.members !== undefined && ' (' + selected.members + ')'}</strong>
          <small>{selected.org || (selected.kind === 'group' ? '群聊 · @我' : '单聊')}</small>
        </div>
        <ChatActions selected={selected} panel={panel} policy={policy} pending={pendingCount} toggle={toggle} />
          <details className="ding-chat-menu" open={showMore}>
            <summary title={t('ding.more')} aria-label={t('ding.more')} aria-expanded={showMore}
              onClick={event => { event.preventDefault(); setShowMore(!showMore) }}><Icon name="more" /></summary>
            <div onClick={() => setShowMore(false)}>
              <Button size="sm" onClick={() => void call('POST dingtalk/conversations/:id/mark', { id, body: { profile, pinned: !selected.pinned, read: false } })
                .then(onRefresh, error => notify(t(failureKey(error))))}>{t(selected.pinned ? 'ding.unpin' : 'ding.pin')}</Button>
              {['稍后处理','特别关注'].map(label => <Button key={label} size="sm" title="仅本次面板有效"
                onClick={() => setMarks(marks.includes(label) ? marks.filter(m => m !== label) : [...marks, label])}>
                {marks.includes(label) ? '取消' : ''}{label}</Button>)}
              <Button size="sm" disabled={historyState === 'loading'}
                onClick={() => { historyOpened.current = true; void refreshHistory(false) }}>{t('ding.refreshChat')}</Button>
            </div>
          </details>
      </header>
      {(!connected || status?.historyIncomplete || status?.reason === 'catchup_failed' || response.error) && <div className="ding-banner" role="status">
        {t(status?.reason ? `ding.reason.${status.reason}` : connected && status?.historyIncomplete ? 'ding.historyIncomplete' : 'ding.error.offline')}
        <Button size="sm" onClick={() => void refreshStatus()}>{t('ding.refreshStatus')}</Button>
      </div>}
      {blocked && <div className="dt-banner warn" role="status">已屏蔽此号，恢复后可继续协作。</div>}
      {policy.mode === 'drill' && <div className="dt-banner warn" role="status">安全演练中，人工发送、审核发送和自动放行均已锁定。</div>}
      {historyState === 'loading' && <div className="ding-banner" role="status">{t('ding.historyLoading')}</div>}
      {historyState === 'failed' && <div className="ding-banner" role="alert">{t('ding.historyFailed')}
        <Button size="sm" onClick={() => void refreshHistory(false)}>{t('retry')}</Button></div>}
      <div className="ding-feed dt-feed" ref={scroller} onScroll={event => {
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

      {panes.handle('composer')}
      <Composer profile={profile} conversation={selected} connected={canSend} entry={composer} setEntry={setComposer} refresh={refresh}
        reported={page?.manualSends ?? []} panes={panes} mode={policy.mode} toggleMode={() => policy.setMode(policy.mode === 'drill' ? 'normal' : 'drill')}
        directory={() => toggle('directory')} pending={pending.length} jump={() => jump(pending[reviewIndex.current++ % pending.length]!.id, 'draft')} />
      {undo && <div className="ding-undo" role="status">{t('ding.dismissed')}
        <Button size="sm" variant="outline" onClick={() => void restore()}>{t('ding.undo')}</Button></div>}
    </section>
}
