import { useState } from 'react'
import type { Conversation } from '../../../im-core/types.ts'
import { usePoll } from '../../api.ts'
import { Toggle } from '../../im/shared.tsx'
import { Skills } from '../../im/skills.tsx'
import { useAction, usePanel } from '../../provider.tsx'
import type { Policy } from './policy.ts'

const scope = 'dingtalk:default'
const persona = { 'style.md': '总体风格', 'people.md': '称呼规范与联系人', 'group-prompt.md': '群聊约束' }
function Persona() {
  const { im, notify } = usePanel()
  const poll = usePoll(() => im('GET memory/notes', { query: { scope } }), [im])
  const [edit, setEdit] = useState<{ file: string; value: string; revision: number }>()
  const save = useAction(async () => {
    if (!edit) return
    await im('PUT memory/notes/:id', { id: edit.file, body: { scope, baseRevision: edit.revision, content: edit.value } })
    await poll.reload()
    setEdit(undefined)
    notify('已保存到账号记忆')
  })
  return <section className="dt-set-card"><h5>人设与指令</h5>
    <small>与记忆中心的账号笔记同步。每次编辑一个文件。</small>
    {poll.error && <p role="alert">读取人设失败</p>}
    {(Object.keys(persona) as (keyof typeof persona)[]).map(file => {
      const data = poll.data
      return data && <label key={file}>{persona[file]} · {file}
        <textarea rows={4} value={edit?.file === file ? edit.value : data.notes[file] ?? ''}
          disabled={save.busy || (!!edit && edit.file !== file)} onChange={event =>
            setEdit({ file, value: event.target.value, revision: edit?.revision ?? data.revision })} /></label>
    })}
    <button className="dt-btn primary" disabled={!edit || save.busy} onClick={save.run}>保存人设</button>
    {edit && <button className="dt-btn" disabled={save.busy} onClick={() => setEdit(undefined)}>放弃修改</button>}
  </section>
}

function General({ policy, items, unlock }: { policy: Policy; items: Conversation[]; unlock: () => void }) {
  const { settings, channel, status, mode, busy, profile } = policy
  const name = (id: string) => items.find(c => c.id === id)?.title ?? id
  const { t } = usePanel()
  return <>
    <section className="dt-set-card"><h5>协作与演练安全模式</h5>
      <div className="dt-seg">
        <button className={mode === 'normal' ? 'active' : ''} disabled={busy || mode === 'normal'} onClick={() => policy.setMode('normal')}>正常协作</button>
        <button className={mode === 'drill' ? 'active' : ''} disabled={busy || mode === 'drill'} onClick={() => policy.setMode('drill')}>安全演练（禁外发）</button>
      </div>
      <small>{mode === 'drill' ? '已禁止外发，切回正常协作需要解锁。' : '进入演练将收回全部放行权限。'}</small>
    </section>
    <section className="dt-set-card"><h5>DWS 账号与大脑连接</h5>
      <strong>{channel?.account?.name} · {channel?.account?.org}</strong>
      <span>Profile · {profile ?? '暂无账号'}</span>
      <div className="dt-set-row">实时监听<span>{channel ? t(`ding.connection.${channel.connectionState}`) : '状态未知'}</span></div>
      <div className="dt-set-row">Superagent 大脑<span>{status?.brain.ready ? '已就绪' : '未就绪'}</span></div>
      <button className="dt-btn" onClick={unlock}>{t('ding.unlock')}</button>
    </section>
    {settings && <>
      <section className="dt-set-card"><h5>机器人与服务号过滤</h5>
        <div className="dt-set-row">自动屏蔽企业/群机器人<Toggle label="自动屏蔽企业/群机器人" checked={settings.filterEnterpriseBots}
          disabled={busy} toggle={() => policy.filter({ filterEnterpriseBots: !settings.filterEnterpriseBots })} /></div>
        <div className="dt-set-row">自动屏蔽系统服务号<Toggle label="自动屏蔽系统服务号" checked={settings.filterServiceAccounts}
          disabled={busy} toggle={() => policy.filter({ filterServiceAccounts: !settings.filterServiceAccounts })} /></div>
        {settings.blocked.map(item => <div className="dt-set-row" key={item.id}>{name(item.id)}
          <button className="im-chip" disabled={busy} onClick={() => policy.block(item.id, false)}>恢复</button></div>)}
      </section>
      <section className="dt-set-card"><h5>白名单一键放行 ({settings.releases.length})</h5>
        {!settings.releases.length && <small>暂无自动放行会话</small>}
        {settings.releases.map(item => <div className="dt-set-row" key={item.id}>{name(item.id)}
          <button className="im-chip danger-soft" disabled={busy} onClick={() => policy.release(item.id, false)}>收回</button></div>)}
        {!!settings.releases.length && <button className="dt-estop-pill" onClick={policy.stop}>全部急停</button>}
      </section>
    </>}
  </>
}

export function WorkbenchSettingsDrawer({ close, policy, items, unlock }: {
  close: () => void; policy: Policy; items: Conversation[]; unlock: () => void
}) {
  const [tab, setTab] = useState('常规')
  const { navigate } = usePanel()
  return <>
    <header className="dt-right-head"><strong>工作台设置</strong><button className="im-chip" onClick={close}>关闭</button></header>
    <div className="dt-seg im-settings-tabs">{['常规','人设与指令','技能'].map(name =>
      <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{name}</button>)}</div>
    <div className="dt-right-body">
      {policy.error && <p role="alert">工作台状态不可用，发送已锁定。</p>}
      {tab === '常规' ? <General policy={policy} items={items} unlock={unlock} /> : tab === '技能' ? <Skills /> : <Persona key={policy.profile} />}
      <button className="dt-btn primary" onClick={() => navigate({ page: 'memory' })}>前往统一记忆中心 →</button>
    </div>
  </>
}
