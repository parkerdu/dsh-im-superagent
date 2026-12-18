import { useEffect, useRef, useState, type SetStateAction } from 'react'
import type { Conversation } from '../im-core/types.ts'
import { usePoll } from './api.ts'
import { Chat } from './channels/dingtalk/chat.tsx'
import { usePolicy, type Panel } from './channels/dingtalk/policy.ts'
import { WorkbenchSettingsDrawer } from './channels/dingtalk/settings.tsx'
import { ImAvatar } from './ding-avatar.tsx'
import { type ComposeEntry, emptyCompose } from './im/composer.tsx'
import type { DraftEntry } from './im/draft-card.tsx'
import { Glyph, type GlyphName } from './im/glyph.tsx'
import { usePanes } from './im/panes.tsx'
import { ReplyDirectory } from './im/reply-directory.tsx'
import { consumeConversationTraceReturn, peekConversationTraceReturn } from './im/return-anchor.ts'
import { DINGTALK_POLL, countText, failureKey, modalOpen, time, useOutsidePointer } from './im/shared.tsx'
import { usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { formatChatPreview } from './text.ts'

const filters = ['all', 'pinned', 'unread', 'mention', 'dm', 'group', 'review'] as const
type Filter = typeof filters[number]
const filterIcons: Record<Filter, GlyphName> = {
  all: 'chat', pinned: 'pin', unread: 'unread', mention: 'at', dm: 'user', group: 'users', review: 'review',
}
const matchesGroup = {
  all: () => true, pinned: (item: Conversation) => item.pinned, unread: (item: Conversation) => item.unreadCount > 0,
  mention: (item: Conversation) => item.hasMentionMe, dm: (item: Conversation) => item.kind === 'dm',
  group: (item: Conversation) => item.kind === 'group', review: (item: Conversation) => item.pendingDraftCount > 0,
} satisfies Record<Filter, (item: Conversation) => boolean>
const shortDate = (at: number) => {
  const date = new Date(at)
  const pad = (part: number) => String(part).padStart(2, '0')
  return date.toDateString() === new Date().toDateString() ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function DingTalkPage({ active, pending }: { active: boolean; pending: number }) {
  const { call, t, navigate } = usePanel()
  const policy = usePolicy()
  const panes = usePanes()
  const [panel, setPanel] = useState<Panel>()
  const [collapsed, setCollapsed] = useState(false)
  const [custom, setCustom] = useState(false)
  const [kind, setKind] = useState('all')
  const shell = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!shell.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => { if (entry?.contentRect.width) setWidth(entry.contentRect.width) })
    observer.observe(shell.current)
    return () => observer.disconnect()
  }, [])
  const [extra, setExtra] = useState('')
  const [marks, setMarks] = useState<Record<string, string[]>>({})
  const [anchor, setAnchor] = useState<{ message: string }>()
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
  const [selection, setSelection] = useState<{ profile: string; item: Conversation; preview?: boolean }>()
  const [showAccount, setShowAccount] = useState(false)
  const [showMore, setShowMore] = useState(false)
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
      if (!active || event.key !== 'Escape' || modalOpen()) return
      const close = showAccount ? () => setShowAccount(false) : showMore ? () => setShowMore(false) : panel ? () => setPanel(undefined) : undefined
      if (!close) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [active, showAccount, showMore, panel])
  const status = policy.channel
  const account = status?.account
  const profile = account?.profile
  const items = list.data?.all.profile === profile ? list.data?.all.items ?? [] : []
  const shown = list.data?.shown.profile === profile ? list.data?.shown.items ?? [] : []
  // Restore exact conversation when returning from a DSH draft Session, else preview the first desktop conversation.
  useEffect(() => {
    if (!active || !profile || !items.length) return
    const pendingReturn = peekConversationTraceReturn(profile)
    if (pendingReturn) {
      const target = items.find(item => item.id === pendingReturn.conversationId)
      if (target) {
        consumeConversationTraceReturn(profile)
        setBack(false)
        setSelection({ profile, item: target })
        return
      }
    }
    if (width > 763 && selection?.profile !== profile)
      setSelection({ profile, item: items[0]!, preview: true })
  }, [active, width, profile, items, selection])
  const selected = selection?.profile === profile && selection ? items.find(item => item.id === selection.item.id) ?? selection.item : undefined
  const connected = status?.connectionState === 'connected' && !policy.error
  const directoryState = directoryRequest && directoryRequest.profile === profile ? directoryRequest.state : status?.directoryState
  const review = items.reduce((sum, item) => sum + item.pendingDraftCount, 0)
  const unread = items.reduce((sum, item) => sum + item.unreadCount, 0)
  const counts: Partial<Record<Filter, number>> = { all: unread, unread, review,
    mention: items.filter(matchesGroup.mention).length,
    group: items.filter(matchesGroup.group).reduce((sum, item) => sum + item.unreadCount, 0) }
  const marked = (id: string) => marks[JSON.stringify([profile, id])] ?? []
  const visible = shown.filter(matchesGroup[filter]).filter(c => (kind === 'all' || kind === c.kind)
    && (!extra || (extra === '消息免打扰' ? c.muted : marked(c.id).includes(extra))))
  const extraGroup = (label: string, icon: GlyphName) => <button key={label} className={'dt-g-item' + (label === extra ? ' active' : '')}
    onClick={() => { setFilter('all'); setKind('all'); setExtra(label) }}>
    <Glyph name={icon} size={15} /><span>{label}</span>
  </button>
  const connection = policy.error ? 'disconnected' : status?.connectionState ?? 'disconnected'
  const memoryErrors = (jobs?.failed ?? 0) + (jobs?.blocked ?? 0)
  const memoryStatus = memoryErrors ? t('ding.memoryFailed', { count: memoryErrors })
    : jobs?.running || jobs?.queued ? t('ding.memoryBusy', { count: jobs?.queued ?? 0 }) : t('ding.memoryReady')
  const refresh = async () => {
    try { await call('POST dingtalk/status/refresh'); await policy.reload() } catch { /* Status polling reports connectivity. */ }
  }
  const refreshDirectory = async () => {
    if (!profile) return
    setDirectoryRequest({ profile, state: 'loading' })
    try {
      await call('POST dingtalk/conversations/refresh', { body: { profile } })
      await Promise.all([list.reload(), policy.reload()])
      setDirectoryRequest(undefined)
    } catch { setDirectoryRequest({ profile, state: 'failed' }) }
  }
  const select = (item: Conversation, message?: string) => {
    if (!profile) return
    setShowMore(false)
    setAnchor(message ? { message } : undefined)
    setSelection({ profile, item })
  }
  const chatKey = JSON.stringify([profile, selected?.id])
  const updateComposer = (change: SetStateAction<ComposeEntry>) => setComposers(current => ({
    ...current, [chatKey]: typeof change === 'function' ? change(current[chatKey] ?? emptyCompose) : change,
  }))
  const toggle = (next: Panel) => { setShowAccount(false); setPanel(panel === next ? undefined : next) }
  const group = (value: Filter) => {
    const label = t(`ding.filter.${value}`)
    const count = counts[value] ?? 0
    const active = !extra && value === filter
    return <button className={'ding-group-button dt-g-item' + (active ? ' active' : '')} key={value}
      aria-label={label} title={label} aria-pressed={active} onClick={() => { setExtra(''); setKind('all'); setFilter(value) }}>
      <Glyph name={filterIcons[value]} size={15} />
      <span className="dt-g-label">{label}</span>
      {count > 0 && <span className={'ding-group-count dt-g-count' + (value === 'review' ? ' alert' : '')}>{countText(count)}</span>}
    </button>
  }
  const memory = () => navigate({ page: 'memory' })
  const release = new Set(policy.settings?.releases.map(item => item.id))
  const blocked = new Set(policy.replies.filter(d => d.state === 'blocked_for_review').map(d => d.conversation))
  const ask = new Set(policy.replies.filter(d => d.state === 'ask_owner').map(d => d.conversation))
  const openSettings = () => toggle('settings')
  const close = () => setPanel(undefined)
  const [back, setBack] = useState(false)
  const choose = (item: Conversation, message?: string) => {
    select(item, message)
    setBack(false)
    if (message && width && width <= 1048) close()
  }
  return <div ref={shell} className="ding-workspace dt-shell" hidden={!active} data-chat={!!selected && !selection?.preview && !back}>
    <div className="dt-columns" style={{ ['--right-width' as string]: panes.right + 'px' }}>
      {!collapsed && <>
        <nav id="pane-groups" style={{ width: panes.groups }} className="ding-groups dt-groups" aria-label={t('ding.groups')}>
          <div className="dt-groups-head">
            <button className="dt-icon-btn" title="折叠分组栏" onClick={() => setCollapsed(true)}><Glyph name="collapse" /></button>
            <strong>{t('ding.groups')}</strong>
            <button className="dt-icon-btn" title="工作台设置" onClick={openSettings}><Glyph name="gear" size={15} /></button>
          </div>
          <div className="ding-group-scroll dt-groups-scroll">
            {filters.filter(f => f !== 'review').map(group)}
            {extraGroup('稍后处理', 'clock')}
            <button className="dt-g-item" disabled title="当前目录不提供通知分类"><Glyph name="bell" size={15} /><span>通知</span></button>
            {extraGroup('消息免打扰', 'bellOff')}
            {extraGroup('特别关注', 'star')}
            <button className="dt-g-item" aria-expanded={custom} onClick={() => setCustom(!custom)}>{custom ? '▾' : '▸'} 我创建的</button>
            {custom && <small className="im-muted">当前目录未提供自建分组</small>}
            <hr className="ding-group-divider dt-divider" />
            {group('review')}
            <button className={'dt-g-item' + (panel === 'directory' ? ' active' : '')} onClick={() => toggle('directory')}>
              <Glyph name="folder" size={15} /><span>回复目录</span>
            </button>
            <button className={'dt-g-item' + (panel === 'settings' ? ' active' : '')} onClick={openSettings}>
              <Glyph name="gear" size={15} /><span>工作台设置</span>
            </button>
            {memoryErrors > 0 && <button className="ding-group-button dt-g-item" aria-label={t('ding.memoryLibrary')} onClick={memory}>
              <Glyph name="info" size={15} /><span>记忆异常</span><span className="ding-group-count dt-g-count alert">{memoryErrors}</span></button>}
          </div>
          <button className="ding-account dt-account-anchor" aria-label={t('ding.account')} aria-expanded={showAccount}
            onClick={() => { setShowMore(false); setShowAccount(!showAccount) }}>
            <span className="dt-conv-av"><ImAvatar name={account?.name ?? ''} avatarUrl={account?.avatarUrl} size="sm" />
              <span className={'im-av-dot' + (!connected ? ' warn' : '')} /></span>
            <span className="dt-conv-copy"><strong className="dt-preview">{account?.name ?? t('ding.account')}</strong><small>{policy.label}</small></span>
          </button>
        </nav>
        {panes.handle('groups')}
      </>}
      {showAccount && <aside className="ding-account-popover im-popover" aria-label={t('ding.account')}>
        <strong>{account?.name ?? t('ding.account')}</strong>
        <span>{account?.org} · {account?.profile}</span><span>{t(`ding.connection.${connection}`)}</span>
        {status?.lastEventAt && <span>{t('ding.lastEvent', { time: time(status.lastEventAt, t, true) })}</span>}
        <button className="dt-btn" onClick={() => { setShowAccount(false); void refresh() }}>{t('ding.refreshStatus')}</button>
        <button className="dt-btn" onClick={() => navigate(settingsRoute('deployment'))}>{t('ding.settings')}</button>
      </aside>}
      <aside id="pane-list" style={{ width: panes.list }} className="ding-conversations dt-list" aria-label={t('ding.conversations')}>
        <div className="ding-list-head dt-list-top">
          <div className="dt-list-header">
            {collapsed && <button className="dt-icon-btn" title="展开分组栏" onClick={() => setCollapsed(false)}><Glyph name="expand" /></button>}
            <h2>{extra || t(`ding.filter.${filter}`)}</h2>
            <div className="dt-list-seg" role="group" aria-label="会话类型筛选">
              {['all','dm','group'].map((k, i) => <button key={k} className={'dt-list-seg-btn' + (k === kind ? ' active' : '')}
                aria-pressed={k === kind} onClick={() => { setKind(k); if (filter === 'dm' || filter === 'group') setFilter('all') }}>
                {['全部','私聊','群聊'][i]}</button>)}
            </div>
          </div>
          <div className="ding-directory-controls dt-search-pill">
            <Glyph name="search" size={13} />
            <input id="dt-search-input" type="search" value={search} onChange={event => setSearch(event.target.value)}
              aria-label={t('ding.search')} placeholder={t('lang') === 'en' ? t('ding.search') : '搜索联系人、群或消息'} />
            <button title={t('ding.refreshDirectory')} aria-label={t('ding.refreshDirectory')} disabled={!connected || directoryState === 'loading'}
              onClick={refreshDirectory}><Glyph name="refresh" size={14} /></button>
          </div>
          {directoryState === 'failed' && <small role="alert">{t('ding.directoryFailed')}</small>}
          <button className="ding-back im-chip" onClick={openSettings}>工作台设置</button>
        </div>
        <div className="dt-list-scroll">
          {!visible.length && <p className="ding-empty">{list.error ? t(failureKey(list.error)) : t('ding.noConversations')}</p>}
          {visible.map(item => <button className={'ding-conversation dt-conv' + (selected?.id === item.id ? ' selected' : '')}
            data-pinned={item.pinned || undefined}
            key={item.id} aria-current={selected?.id === item.id} onClick={() => choose(item)}>
            <span className="dt-conv-av"><ImAvatar name={item.title} group={item.kind === 'group'} avatarUrl={item.avatarUrl} memberAvatars={item.memberAvatars} size="lg" />
              {item.unreadCount > 0 && <span className="dt-unread" aria-label={t('ding.unread', { count: item.unreadCount })}>{countText(item.unreadCount)}</span>}
            </span>
            <span className="dt-conv-copy">
              <span className="dt-conv-r1"><strong className="dt-conv-title" title={item.title}>{item.title}</strong>
                {item.groupTag && <span className="dt-gtag">{item.groupTag}</span>}
                {item.org && <span className="dt-org" title={item.org}>{t('ding.org', { name: item.org })}</span>}
                {(item.previewAt || item.updatedAt) > 0 && <time className="dt-time">{shortDate(item.previewAt || item.updatedAt)}</time>}</span>
              <span className="dt-conv-r2">
                {blocked.has(item.id) ? <span className="dt-tag block">拦截</span> : ask.has(item.id) ? <span className="dt-tag ask">求助</span>
                  : item.pendingDraftCount > 0 && <span className="dt-tag review">{t('ding.reviewCount', { count: item.pendingDraftCount })}</span>}
                {release.has(item.id) && <span className="dt-tag auto">自动放行</span>}
                {item.hasMentionMe && <span className="ding-mention dt-mention-txt">{t('ding.mentioned')}</span>}
                <span className="ding-preview dt-preview">{formatChatPreview(t, item.preview)}</span>
                {item.muted && <Glyph name="bellOff" size={12} />}
              </span>
            </span>
          </button>)}
        </div>
      </aside>
      {panes.handle('list')}
      {selected && account ? <Chat key={chatKey} account={account} selected={selected} policy={policy} panes={panes} active={active && (!back || width > 763)} preview={!!selection?.preview}
        marks={marked(selected.id)} setMarks={value => setMarks(current => ({ ...current, [chatKey]: value }))}
        panel={panel} toggle={toggle} pendingCount={pending} anchor={anchor} onAnchor={message => setAnchor({ message })} clearAnchor={() => setAnchor(undefined)}
        entries={entries} setEntry={setEntry} composer={composers[chatKey] ?? emptyCompose} setComposer={updateComposer}
        showMore={showMore} setShowMore={open => { setShowAccount(false); setShowMore(open) }}
        onBack={() => setBack(true)} onRefresh={list.reload} refreshStatus={refresh} />
        : <section className="ding-no-chat"><Glyph name="ding" size={36} /><p>{t('ding.select')}</p>
          {policy.error && <button className="dt-btn" onClick={() => navigate(settingsRoute('deployment'))}>工作台连接不可用，检查部署设置</button>}
          {status?.reason && <p>{t(`ding.reason.${status.reason}`)}</p>}
          {!!policy.settings?.releases.length && <button className="dt-estop-pill" onClick={policy.stop}>急停</button>}
        </section>}
      {panel === 'directory' && <>{panes.handle('right')}
        <aside id="pane-right" data-testid="ding-reply-directory" className="dt-right" style={{ width: panes.right }}>
          <ReplyDirectory current={selected?.id} items={items} replies={policy.replies} jump={choose} close={close} />
        </aside>
      </>}
    </div>
    {panel === 'settings' && <WorkbenchSettingsDrawer policy={policy} items={items} close={close} />}
    <footer className="ding-status dt-status" aria-live="polite">
      <span><span className={'im-dot' + (!connected ? ' warn' : '')} /> {t(`ding.connection.${connection}`)} · {account?.name} · {policy.label}</span>
      <span className="dt-status-hint">拖拽分割线调整大小，双击恢复默认</span>
      <button className="dt-mem-link" data-error={memoryErrors > 0} onClick={memory}>{memoryStatus}</button>
    </footer>
  </div>
}
