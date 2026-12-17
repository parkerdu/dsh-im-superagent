import { useState } from 'react'
import type { Conversation } from '../../../im-core/types.ts'
import { Button, Modal } from '../../controls.tsx'
import { Glyph } from '../../im/glyph.tsx'
import { usePanel } from '../../provider.tsx'
import type { Panel, Policy } from './policy.ts'

export function ChatActions({ selected, panel, toggle, policy, pending }: {
  selected: Conversation; panel: Panel; toggle: (panel: Panel) => void; policy: Policy; pending: number
}) {
  const { notify } = usePanel()
  const { settings, busy, canSend } = policy
  const [open, setOpen] = useState(false)
  const [checked, setChecked] = useState(false)
  const released = settings?.releases.some(r => r.id === selected.id) ?? false
  const blocked = settings?.blocked.some(r => r.id === selected.id) ?? false
  const close = () => { setOpen(false); setChecked(false) }
  return <div className="dt-chat-right">
    <div className="dt-ai-cluster">
      {!!settings?.releases.length && <button className="dt-estop-pill" title="立即收回全部会话的放行权限" onClick={policy.stop}>
        <Glyph name="stop" size={13} />急停</button>}
      <button className={'dt-auto-pill' + (released ? ' on' : '')} aria-pressed={released}
        disabled={busy || (!released && (!canSend || blocked))} onClick={() => released ? policy.release(selected.id, false) : setOpen(true)}>
        <span className="dt-mini-switch" />一键放行</button>
      {selected.kind === 'dm' && <button aria-label={blocked ? '恢复此号' : '屏蔽此号'} className={'dt-block-btn' + (blocked ? ' blocked' : '')}
        disabled={busy || !settings} onClick={() => policy.block(selected.id, !blocked)}>
        <Glyph name="ban" size={14} /><span>{blocked ? '已屏蔽' : '屏蔽此号'}</span></button>}
    </div>
    <span className="dt-head-sep" />
    <div className="dt-icon-cluster">
      <button className="dt-icon-btn muted-icon" title="暂不支持音视频通话" disabled><Glyph name="phone" /></button>
      <button className={'dt-icon-btn' + (panel === 'directory' ? ' active' : '')} title="回复目录" aria-label="回复目录"
        onClick={() => toggle('directory')}><Glyph name="folder" />{pending > 0 && <span className="mini-dot" />}</button>
      <button className="dt-icon-btn" title="协同建群" onClick={() => notify('请在钉钉客户端发起群聊')}><Glyph name="userPlus" /></button>
      <button className="dt-icon-btn" title="搜索聊天记录" onClick={() => document.getElementById('dt-search-input')?.focus()}><Glyph name="search" /></button>
      <button className={'dt-icon-btn' + (panel === 'settings' ? ' active' : '')} title="工作台设置" aria-label="工作台设置"
        onClick={() => toggle('settings')}><Glyph name="gear" /></button>
    </div>
    <Modal open={open} title={'开启按会话「一键放行」 · ' + selected.title} onClose={close} closeLabel="关闭" footer={<>
      <Button onClick={close}>取消</Button>
      <Button variant="primary" disabled={!checked || !canSend || blocked || released} onClick={() => {
        if (checked && canSend && !blocked && !released) { close(); void policy.release(selected.id, true) }
      }}>确认开启</Button>
    </>}>
      <p>仅放行开启后该会话的新稿，历史待审稿不会补发。每条消息仍须通过两次审核，急停可收回全部放行权限。</p>
      <label className="im-confirm"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
        我理解消息发出后无法通过接口撤回</label>
    </Modal>
  </div>
}
