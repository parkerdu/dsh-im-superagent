import { useEffect, useRef, useState, type SetStateAction } from 'react'
import type { ChatMessage, Conversation, SendState } from '../../im-core/types.ts'
import { ApiError } from '../api.ts'
import { Button, Icon, Modal } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { Glyph } from './glyph.tsx'
import type { Panes } from './panes.tsx'
import { failureKey } from './shared.tsx'

export type ComposeEntry = { text: string; clientId: string; quote?: ChatMessage; attempt?: SendState }
export const emptyCompose: ComposeEntry = { text: '', clientId: '' }
export function Composer({ panes, mode, toggleMode, directory, pending, jump, profile, conversation, connected, entry, setEntry, refresh, reported, unlock }: {
  panes: Panes; mode?: string; toggleMode: () => void; directory: () => void; pending: number; jump: () => void
  profile: string; conversation: Conversation; connected: boolean; entry: ComposeEntry; setEntry: (change: SetStateAction<ComposeEntry>) => void
  refresh: () => Promise<void>; reported: { clientMsgId: string; state: SendState }[]; unlock: () => void
}) {
  const { t, call, notify, navigate } = usePanel()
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
  const [enter, setEnter] = useState(true)
  const input = useRef<HTMLTextAreaElement>(null)
  const locked = state === 'sending' || state === 'delivery_unknown' || mode === 'drill'
  const insert = (value: string) => {
    const field = input.current
    if (locked || !field) return
    const next = text.slice(0, field.selectionStart) + value + text.slice(field.selectionEnd)
    if (next.length > 24000) return
    const cursor = field.selectionStart + value.length
    setEntry({ ...entry, text: next, clientId: '', attempt: undefined })
    field.focus()
    requestAnimationFrame(() => field.setSelectionRange(cursor, cursor))
  }
  return <form className="ding-composer" onSubmit={event => { event.preventDefault(); void send() }}>
    {blockedForPeer && <div className="ding-banner" role={peerError ? 'alert' : 'status'}>
      <strong>{t('ding.peerIdRequiredTitle')}</strong><span>{t('ding.error.peerIdRequired')}</span>
    </div>}
    {quote && <div className="ding-compose-quote"><span>{quote.sender} · {quote.text}</span><Button size="sm" title={t('close')}
      aria-label={t('close')} icon={<Icon name="close" />} disabled={state === 'sending' || state === 'delivery_unknown'}
      onClick={() => setEntry({ ...entry, clientId: '', attempt: undefined, quote: undefined })} /></div>}
    {((error && !peerError) || state === 'send_failed' || state === 'delivery_unknown') && <p className="dt-error" role="alert">
      {t(state === 'delivery_unknown' ? 'ding.sendUnknown' : error ?? 'ding.sendFailed')}
      {state === 'delivery_unknown' && <Button size="sm" onClick={() => setResetting(true)}>{t('ding.newMessage')}</Button>}
    </p>}
    {!clientId && reported.some(item => item.state === 'delivery_unknown') && <p className="dt-error" role="status">{t('ding.earlierUnknown')}</p>}
    <div className="dt-composer-wrap" id="pane-composer" style={{ height: panes.composer }}>
      <div className="dt-pill-bar">
        {pending > 0 && <button type="button" className="dt-float-pill accent" onClick={jump}>待审 {pending} ↓</button>}
        <button type="button" className={'dt-float-pill' + (mode === 'drill' ? ' warn' : '')} disabled={!mode} onClick={toggleMode}>
          <span className={'im-dot' + (mode !== 'normal' ? ' warn' : '')} />
          {mode === 'normal' ? '正常协作' : mode === 'drill' ? '安全演练（禁外发）' : '状态待确认'}</button>
        <button type="button" className="dt-float-pill" title="打开/收起回复目录" onClick={directory}><Glyph name="menu" size={13} /></button>
      </div>
      <div className="dt-compose-box">
        <textarea ref={input} id="dt-composer-input" aria-label={t('ding.compose')} value={text} maxLength={24000} readOnly={locked}
          placeholder={mode === 'drill' ? '安全演练模式已锁定外发…' : t('ding.composeTo', { name: conversation.title })}
          onChange={event => setEntry({ ...entry, text: event.target.value, clientId: '', attempt: undefined })}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return
            if (enter ? !event.shiftKey : event.metaKey || event.ctrlKey) { event.preventDefault(); void send() }
          }} />
        <div className="ding-compose-foot dt-compose-toolbar">
          <div className="dt-tool-left">
            <button type="button" className="dt-tbtn" title="表情" disabled={locked} onClick={() => insert('😊')}><Glyph name="smile" /></button>
            <button type="button" className="dt-tbtn" title="点赞" disabled={locked} onClick={() => insert('👍')}><Glyph name="thumb" /></button>
            <button type="button" className="dt-tbtn" title="提及" disabled={locked} onClick={() => insert('@')}>@</button>
            <button type="button" className="dt-tbtn" title="格式" onClick={() => notify('文字链接格式为 [名称](来源网址)，不支持内联图片')}>Aa<span className="aa-dot" /></button>
            <button type="button" className="dt-tbtn" title="暂不支持截图" disabled><Glyph name="scissors" /></button>
            <button type="button" className="dt-tbtn" title="暂不支持附件" disabled><Glyph name="upload" /></button>
            <button type="button" className="dt-tbtn" title="回复目录" onClick={directory}><Glyph name="plusCircle" /></button>
          </div>
          <div className="dt-tool-right">
            <button type="button" className="dt-tbtn" title="记忆中心" onClick={() => navigate({ page: 'memory' })}>AI</button>
            <button type="button" className="dt-tbtn" title="展开/还原输入区高度" onClick={() => panes.resize('composer', panes.composer > 200 ? 156 : 260)}>
              <Glyph name="fullscreen" size={14} /></button>
            <span className={'dt-split-send' + (disabled ? '' : ' ready')}>
              <button disabled={disabled} type="submit" title={mode === 'drill' ? '安全演练禁止外发' : !connected ? t('ding.error.offline')
                : blockedForPeer ? t('ding.peerIdRequiredTitle') : undefined}>{t(state === 'send_failed' ? 'ding.retrySend'
                  : state === 'sending' ? 'ding.state.sending' : 'ding.manualSend')}</button>
              <button type="button" className="dt-send-caret" title={'切换快捷键 · 当前 ' + (enter ? 'Enter' : 'Cmd/Ctrl + Enter')} onClick={() => {
                setEnter(!enter); notify((enter ? 'Cmd/Ctrl + Enter' : 'Enter') + ' 发送')
              }}>▾</button>
            </span>
          </div>
        </div>
      </div>
    </div>
    <Modal open={resetting} title={t('ding.confirmNewMessage')} closeLabel={t('close')} onClose={() => setResetting(false)} footer={<>
      <Button onClick={() => setResetting(false)}>{t('cancel')}</Button>
      <Button variant="primary" onClick={() => {
        setResetting(false); setEntry(emptyCompose); setError(undefined)
      }}>{t('confirm')}</Button>
    </>} />
  </form>
}
