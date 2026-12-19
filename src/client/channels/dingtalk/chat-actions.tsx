import { useState } from 'react'
import type { Conversation } from '../../../im-core/types.ts'
import { ReleaseConfirm } from './release-settings.tsx'
import { Glyph } from '../../im/glyph.tsx'
import { usePanel } from '../../provider.tsx'
import type { Panel, Policy } from './policy.ts'

export function ChatActions({ selected, panel, toggle, policy, pending }: {
  selected: Conversation; panel: Panel; toggle: (panel: Panel) => void; policy: Policy; pending: number
}) {
  const { notify } = usePanel()
  const { settings, busy, canSend } = policy
  const [open, setOpen] = useState(false)
  const released = settings?.releases.some(r => r.id === selected.id) ?? false
  const blocked = settings?.blocked.some(r => r.id === selected.id) ?? false
  const rules = settings?.releasePolicy
  const state = !rules || policy.error ? '待确认' : blocked ? '已屏蔽' : rules.blacklist.includes(selected.id) ? '已禁止'
    : policy.mode === 'drill' || settings.releasePaused ? '已暂停' : rules.whitelist.includes(selected.id) ? '已开启' : '跟随全局'
  const locked = !canSend || blocked || !!settings?.releasePaused
  return <div className="dt-chat-right">
    <div className="dt-ai-cluster">
      {policy.armed && <button className="dt-estop-pill" title="立即收回全部会话的放行权限" onClick={policy.stop}>
        <Glyph name="stop" size={13} />急停</button>}
      <button className={'dt-auto-pill' + (released ? ' on' : '')} aria-pressed={released}
        aria-label="一键放行" title={state === '已暂停' ? '请在安全与门禁中恢复放行' : '一键放行 · ' + state}
        disabled={busy || (!released && locked)} onClick={() => released ? policy.release(selected.id, false) : setOpen(true)}>
        <span className="dt-mini-switch" /><span>一键放行<small>{state}</small></span></button>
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
    {open && <ReleaseConfirm title={'为「' + selected.title + '」开启一键放行？'} close={() => setOpen(false)}
      disabled={locked || released} confirm={() => policy.release(selected.id, true)} />}
  </div>
}
