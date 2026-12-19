import { useId, useRef, useState } from 'react'
import type { ChatMessage, Draft, SendState } from '../../im-core/types.ts'
import { ApiError } from '../api.ts'
import { Button, Modal } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { errorText, formatChatPreview } from '../text.ts'
import { rememberDraftTraceReturn } from './return-anchor.ts'
import { failureKey, gateReason, modalOpen, reviewable, RichText } from './shared.tsx'
import { SkillPreview } from './skills.tsx'

export type CorrectionChoice = 'once' | 'memory' | 'soul_proposal'
export type DraftEntry = {
  mode: 'edit' | 'correct' | 'clue' | 'saved'
  revision: number; original: string; initial: string; value: string
  action?: CorrectionChoice
  saved?: { text: string; version: number }
}

function TraceIcon({ size = 13 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M2 8.5h2.4l1.6-4.2 2.4 7.4 1.7-3.2H14" />
  </svg>
}

export function DraftCard({ draft, profile, connected, lockReason, refresh, source, jump, highlighted, showMemory, dismiss,
  entry, setEntry, historyIncomplete }: {
  draft: Draft; profile: string; connected: boolean; lockReason?: string; refresh: () => Promise<void>; source?: ChatMessage
  entry?: DraftEntry; setEntry: (value?: DraftEntry) => void; historyIncomplete: boolean
  jump: () => void; highlighted: boolean; showMemory: () => void; dismiss: (value: { revision: number; expiresAt: number }) => void
}) {
  const { t, call, im, notify, openSession } = usePanel()
  const entryId = useId()
  const [reason, setReason] = useState('')
  const [confirm, setConfirm] = useState<'stale' | 'close' | 'discard'>()
  const [error, setError] = useState<ReturnType<typeof failureKey>>()
  const [busy, setBusy] = useState(false)
  const [sendState, setSendState] = useState<SendState>()
  const running = useRef(false)
  const stale = draft.staleNewMsgCount > 0
  const changedRevision = entry !== undefined && entry.revision !== draft.revision
  const visible = sendState === 'delivery_unknown' ? sendState : draft.state
  const generating = visible === 'generating' || visible === 'regenerating'
  const failed = visible === 'generation_failed'
  const available = reviewable({ ...draft, state: visible })
  const payload = { profile, revision: entry?.revision ?? draft.revision }
  const sessionId = draft.workerSessionId

  const [route, setRoute] = useState<string>()
  const [proposal, setProposal] = useState<{ proposalId: string; addedRule: string; after: string }>()
  const [preview, setPreview] = useState(false)
  const saved = entry?.saved
  const version = saved?.version ?? draft.revision
  const text = saved?.text ?? draft.submittedText ?? draft.text
  const editing = entry && entry.mode !== 'saved'
  const discard = () => setEntry(entry && saved ? { ...entry, mode: 'saved', value: saved.text, initial: saved.text } : undefined)
  const openTrace = () => {
    if (!sessionId) return
    rememberDraftTraceReturn(profile, draft.conversation, draft.id)
    openSession(sessionId).catch(failure => notify(errorText(failure)))
  }
  const start = (mode: 'edit' | 'correct' | 'clue') => {
    if (changedRevision) return
    const initial = mode === 'edit' ? text : ''
    setEntry({ mode, revision: draft.revision, original: draft.originalText, initial, value: initial, action: 'memory', saved })
    setError(undefined)
  }
  const working = async (action: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(undefined)
    try { await action() } catch (failure) {
      if (!(failure instanceof ApiError && failure.details.dingtalkCode === 'blocked_for_review')) setError(failureKey(failure))
      if (failure instanceof ApiError && failure.details.dingtalkCode === 'stale') setConfirm('stale')
    } finally {
      await refresh()
      running.current = false
      setBusy(false)
    }
  }
  const send = (force = false) => {
    if (busy || !connected || changedRevision || !available || visible === 'ask_owner' || entry?.mode === 'correct' || entry?.mode === 'clue') return
    if ((stale || historyIncomplete) && !force) { setConfirm('stale'); return }
    void working(async () => {
      const body = { ...payload, ...(entry && (entry.mode === 'edit' || entry.mode === 'saved') ? { text: entry.value } : {}), forceSendIfStale: force }
      const { grant } = await call('POST dingtalk/drafts/:id/approval', { id: draft.id, body })
      const result = await call('POST dingtalk/drafts/:id/send', { id: draft.id, body: { ...body, grant } }).catch(error => {
        if (!(error instanceof ApiError) || ![400,403,404,409,503].includes(error.status)) setSendState('delivery_unknown')
        throw error
      })
      setSendState(result.state)
      if (result.state === 'sent') setEntry(undefined)
    })
  }

  const correction = () => {
    if (!entry || !entry.value.trim() || changedRevision || !available) return
    void working(async () => {
      if (entry.mode === 'clue') {
        await im('POST im/:channel/drafts/:id/clue', { id: draft.id, body: { ...payload, ownerClue: entry.value } })
        setRoute('已补充本次拟稿线索')
      } else {
        const action = entry.action ?? 'memory'
        const result = await im('POST im/:channel/drafts/:id/correct', {
          id: draft.id,
          body: { ...payload, correctionFeedback: entry.value, action },
        })
        if (result.action === 'soul_proposal' && result.soulProposal) {
          setProposal(result.soulProposal)
          setRoute('已生成灵魂更新提议，确认后生效')
        } else {
          setProposal(undefined)
          setRoute(({ once: '仅修正本条', memory: '已记入长期记忆 (MEMORY.md)', soul_proposal: '已生成灵魂更新提议' })[result.action])
        }
      }
      setEntry(undefined)
    })
  }
  const confirmSoul = () => {
    if (!proposal || busy) return
    void working(async () => {
      await im('POST memory/soul/confirm', { body: { proposalId: proposal.proposalId } })
      setProposal(undefined)
      setRoute('已更新灵魂 (SOUL.md)')
      notify('已更新灵魂 (SOUL.md)')
    })
  }
  const dirty = !!entry && entry.value !== entry.initial
  const cancel = () => { if (dirty) setConfirm('discard'); else discard() }
  const close = (force = false) => {
    if (!force && !generating) { setConfirm('close'); return }
    void working(async () => {
      dismiss(await call('POST dingtalk/drafts/:id/dismiss', { id: draft.id, body: { ...payload, reason: reason.trim() || undefined } }))
      setEntry(undefined)
    })
  }
  const closeAvailable = available || ['generating', 'generation_failed', 'regenerating', 'deferred'].includes(visible)
  const invalidEdit = entry?.mode === 'edit' && !entry.value.trim()
  const cardTone = generating ? ' generating' : failed ? ' failed'
    : visible === 'blocked_for_review' ? ' blocked' : visible === 'ask_owner' ? ' ask' : visible === 'replied_externally' ? ' terminal' : ''

  // Minimal, quiet drafting card: soft pulse dot + 「正在拟稿中」 + quote + restrained 「查看运行轨迹」 + 「取消」.
  if (generating) {
    return <article className={'ding-draft dt-draft' + cardTone} data-draft-id={draft.id} data-state={visible} data-highlight={highlighted}>
      <header className="dt-draft-head dt-draft-head--quiet">
        <span className="dt-draft-pulse" role="status" aria-live="polite">
          <span className="dt-pulse-dot" aria-hidden />
          <strong>{t(`ding.state.${visible}`)}</strong>
        </span>
        <span className="im-badge muted">v{version}</span>
      </header>
      <button type="button" className="dt-quote-bar" onClick={jump}>↪ {source ? source.sender + ' · ' + formatChatPreview(t, source.text) : t('ding.reference')}</button>
      <div className="ding-draft-actions dt-draft-actions dt-draft-actions--quiet">
        {sessionId && <button type="button" className="dt-trace-btn" data-testid="draft-view-trace" onClick={openTrace}>
          <TraceIcon /><span>{t('ding.viewTrace')}</span>
        </button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => close()}>{t('cancel')}</Button>
      </div>
    </article>
  }

  const failureReason = failed ? (draft.draftError || text) : ''
  return <article className={'ding-draft dt-draft' + cardTone} data-draft-id={draft.id} data-state={visible} data-highlight={highlighted}
    onKeyDown={event => {
      if (modalOpen()) return
      if (event.key === 'Escape' && editing && !busy) { event.stopPropagation(); cancel() }
      if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && (event.metaKey || event.ctrlKey) && available && !invalidEdit) {
        event.preventDefault()
        if (entry?.mode === 'correct' || entry?.mode === 'clue') correction()
        else if (visible !== 'ask_owner') send()
      }
    }}>

    <header className="dt-draft-head"><strong>✦ {t('ding.draft')}</strong>
      <span className={'dt-state-tag ' + (visible === 'blocked_for_review' || failed ? 'blocked' : available ? 'pending' : 'muted')}>
        {t(`ding.state.${visible}`)}</span><span className="im-badge muted">{saved ? '面板暂存 ' : ''}v{version}</span>
      {sessionId && !failed && <button type="button" className="dt-session-link" data-testid="draft-view-session" onClick={openTrace}>
        <TraceIcon size={12} /><span>{t('ding.viewSession')}</span>
      </button>}
    </header>
    <button type="button" className="dt-quote-bar" onClick={jump}>↪ {source ? source.sender + ' · ' + formatChatPreview(t, source.text) : t('ding.reference')}</button>
    {route && <div className="dt-route-banner">{route}<button className="dt-mem-link" onClick={showMemory}>查看记忆</button></div>}
    {proposal && <div className="dt-soul-proposal" data-testid="draft-soul-proposal">
      <strong>提议更新灵魂 (SOUL.md)</strong>
      <span>将新增：+ {proposal.addedRule}</span>
      <pre>{proposal.after}</pre>
      <div className="dt-draft-actions">
        <Button variant="primary" size="sm" disabled={busy} onClick={confirmSoul}>确认写入灵魂 (SOUL.md)</Button>
        <Button size="sm" disabled={busy} onClick={() => setProposal(undefined)}>暂不修改</Button>
      </div>
    </div>}
    {failed && failureReason && <div className="dt-draft-fail-msg" role="alert">{failureReason}</div>}
    {!failed && entry?.mode !== 'edit' && text && <div className="dt-draft-body"><RichText text={text} /></div>}
    {visible === 'blocked_for_review' && <div className="dt-gate-box" role="alert">
      <strong>拦截原因</strong>{draft.gateIssues?.map(issue => <span key={issue} title={issue}>{gateReason(issue)}</span>)}</div>}
    {!!draft.invokedSkills?.length && <button className="dt-skill-pill" onClick={() => setPreview(true)}>
      ✦ 拟稿 Worker 按需调用了技能 · {draft.invokedSkills.length}</button>}
    {preview && <SkillPreview invoked={draft.invokedSkills} close={() => setPreview(false)} />}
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

    {changedRevision && <button className="im-chip" disabled={busy} onClick={() => setEntry(undefined)}>放弃本地修改，读取新版本</button>}
    {visible === 'ask_owner' && !editing && <Button size="sm" disabled={busy || changedRevision} onClick={() => start('clue')}>补充线索</Button>}
    {editing ? <div className="ding-entry dt-inline-box">
      <label htmlFor={entryId}>{entry.mode === 'clue' ? '补充关键事实' : t(entry.mode === 'edit' ? 'ding.editText' : 'ding.feedback')}</label>
      {entry.mode === 'correct' && <div className="dt-correct-modes" role="radiogroup" aria-label="矫正生效方式">
        {([
          ['once', '仅改这一次'],
          ['memory', '记入长期记忆 (MEMORY.md)'],
          ['soul_proposal', '提议更新灵魂 (SOUL.md)'],
        ] as const).map(([value, label]) => <button key={value} type="button" role="radio"
          aria-checked={(entry.action ?? 'memory') === value}
          className={'dt-mode-pill' + ((entry.action ?? 'memory') === value ? ' active' : '')}
          disabled={busy} onClick={() => setEntry({ ...entry, action: value })}>{label}</button>)}
      </div>}
      <textarea id={entryId} className="dt-textarea" autoFocus rows={3} value={entry.value} disabled={busy} maxLength={entry.mode === 'edit' ? 24000 : 4000}
        onChange={event => setEntry({ ...entry, value: event.target.value })} />
      <div className="ding-draft-actions dt-draft-actions">
        {entry.mode === 'edit' ? <>
          <Button variant="primary" size="sm" disabled={!connected || busy || !available || changedRevision || invalidEdit}
            title={!connected ? lockReason ?? t('ding.error.offline') : undefined} onClick={() => send()}>{t('ding.sendEdited')}</Button>
          <Button size="sm" disabled={busy || invalidEdit || changedRevision} onClick={() =>
            setEntry({ ...entry, mode: 'saved', initial: entry.value, saved: { text: entry.value, version: version + 1 } })}>暂存 v{version + 1}</Button>
          <Button size="sm" disabled={busy || entry.value === entry.original} onClick={() => setEntry({ ...entry, value: entry.original })}>{t('ding.revert')}</Button>
        </> : <Button variant="primary" size="sm" disabled={busy || changedRevision || !entry.value.trim() || !available}
          onClick={correction}>{entry.mode === 'clue' ? '提交线索并重拟' : t('ding.submitCorrection')}</Button>}
        <Button size="sm" disabled={busy} onClick={cancel}>{t('cancel')}</Button>
        {closeAvailable && <Button size="sm" disabled={busy || changedRevision} onClick={() => close()}>{t('close')}</Button>}
      </div>
    </div> : visible === 'ask_owner' ? <Button size="sm" disabled={busy || changedRevision} onClick={() => close()}>{t('close')}</Button> : available ? <div className="ding-draft-actions dt-draft-actions">
      <Button size="sm" variant="primary" disabled={!connected || busy || changedRevision} title={!connected ? lockReason ?? t('ding.error.offline') : undefined} onClick={() => send()}>
        {t(busy ? 'ding.state.sending' : visible === 'send_failed' ? 'ding.retrySend' : 'ding.send')}</Button>
      <Button size="sm" variant="outline" disabled={busy || changedRevision} onClick={() => start('edit')}>{t('ding.edit')}</Button>
      <Button size="sm" variant="outline" disabled={busy || changedRevision} onClick={() => start('correct')}>{t('ding.correct')}</Button>
      <Button size="sm" disabled={busy || changedRevision} onClick={() => close()}>{t('close')}</Button>
    </div> : <div className="ding-draft-actions dt-draft-actions">
      {failed && <Button size="sm" variant="outline" disabled={busy} onClick={() => void working(async () => {
        await call('POST dingtalk/drafts/:id/regenerate', { id: draft.id, body: payload })
      })}>{t('ding.regenerate')}</Button>}
      {failed && sessionId && <button type="button" className="dt-trace-btn" data-testid="draft-view-trace" onClick={openTrace}>
        <TraceIcon /><span>{t('ding.viewTrace')}</span>
      </button>}
      {closeAvailable && <Button size="sm" disabled={busy || changedRevision} onClick={() => close()}>{t('close')}</Button>}
    </div>}
    <Modal open={!!confirm} title={confirm === 'close' && !dirty ? '关闭拟稿？' : t(confirm === 'close' ? 'ding.confirmClose' : confirm === 'discard' ? 'ding.confirmDiscard'
      : historyIncomplete ? 'ding.confirmIncomplete' : 'ding.confirmStale')} closeLabel={t('close')}
      onClose={() => setConfirm(undefined)} footer={<>
        <Button onClick={() => setConfirm(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" onClick={() => {
          setConfirm(undefined)
          if (confirm === 'close') close(true)
          else if (confirm === 'discard') discard()
          else send(true)
        }}>{t('confirm')}</Button>
      </>}>
      {confirm === 'close' && <label>关闭原因（选填）
        <input className="dt-textarea" maxLength={500} placeholder="为什么不需要回复？" value={reason}
          onChange={event => setReason(event.target.value)} />
      </label>}
    </Modal>
  </article>
}
