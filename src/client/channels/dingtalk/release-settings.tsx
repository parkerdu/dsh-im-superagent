import { useState } from 'react'
import type { Conversation } from '../../../im-core/types.ts'
import { Button, Modal } from '../../controls.tsx'
import { Glyph } from '../../im/glyph.tsx'
import type { Policy } from './policy.ts'

export function ReleaseConfirm({ title, disabled, close, confirm }: {
  title: string; disabled: boolean; close: () => void; confirm: () => void
}) {
  const [checked, setChecked] = useState(false)
  return <Modal open title={title} onClose={close} closeLabel="关闭" footer={<>
    <Button onClick={close}>取消</Button>
    <Button variant="primary" disabled={!checked || disabled} onClick={() => {
      if (checked && !disabled) { close(); confirm() }
    }}>确认开启</Button>
  </>}>
    <p>AI 会自动发送通过安全检查的新回复，历史待审稿不会补发。可随时点击「急停」暂停所有自动回复。</p>
    <label className="im-confirm"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
      我理解消息发出后无法在这里撤回</label>
  </Modal>
}

type List = 'whitelist' | 'blacklist'
const labels = { whitelist: '白名单', blacklist: '黑名单' }
const display = (item?: Conversation) => item?.title.trim() && item.title !== item.id ? item.title : '未命名会话'

export function SafetyPane({ policy, items }: { policy: Policy; items: Conversation[] }) {
  const { settings, busy, canSend, changeRelease } = policy
  const [query, setQuery] = useState('')
  const [confirm, setConfirm] = useState<'global' | 'resume'>()
  if (!settings) return null
  const { releasePolicy: rules, releasePaused, blocked } = settings
  const directory = new Map(items.map(item => [item.id, item]))
  const name = (id: string) => display(directory.get(id))
  const locked = !canSend || releasePaused
  const search = query.trim().toLowerCase()
  const matches = search ? items.filter(item => display(item).toLowerCase().includes(search)) : []
  const move = (id: string, list: List, prefix: string) => {
    const allow = list === 'whitelist'
    return <button type="button" className="dt-release-link"
      disabled={busy || (allow && (locked || blocked.some(item => item.id === id)))}
      onClick={() => { setQuery(''); void changeRelease({ id, rule: list }, allow) }}>{prefix}{labels[list]}</button>
  }
  const section = (list: List) => {
    const white = list === 'whitelist'
    const enableOnRemove = !white && rules.globalEnabled
    return <section className="dt-release-section" aria-label={labels[list]}>
      <div className="dt-release-heading">
        <strong>{labels[list]}（{rules[list].length}）</strong>
        <span>{white ? '始终允许一键放行' : '始终禁止一键放行'}</span>
      </div>
      {rules[list].length ? <div className="dt-mac-list">
        {rules[list].map(id => <div className="dt-mac-list-row" key={id}>
          <span className="dt-mac-list-name" title={name(id)}>{name(id)}</span>
          {move(id, white ? 'blacklist' : 'whitelist', '移至')}
          <button type="button" className="dt-release-link muted" disabled={busy || (rules.globalEnabled && locked)}
            onClick={() => changeRelease({ id, rule: 'inherit' }, rules.globalEnabled)}>
            {enableOnRemove ? '移出并放行' : '移出'}</button>
        </div>)}
      </div> : <p className="dt-mac-hint">暂未添加会话</p>}
    </section>
  }
  return <div className="dt-mac-stack dt-release">
    <div className="dt-mac-row-head">
      <strong>一键放行与黑白名单</strong>
      {policy.armed && <button className="dt-mac-btn danger" onClick={policy.stop}>全部急停</button>}
    </div>
    <div className="dt-mac-row-head">
      <div><strong>全局一键放行</strong>
        <p className="dt-mac-hint">建议先人工审核，等 AI 熟悉你的习惯后再开启。<br />开启后，除黑名单外的新回复通过安全检查后自动发送。</p>
      </div>
      <button type="button" className={'dt-switch' + (rules.globalEnabled ? ' on' : '')}
        role="switch" aria-checked={rules.globalEnabled} aria-label="全局一键放行"
        disabled={busy || (!rules.globalEnabled && locked)}
        onClick={() => rules.globalEnabled ? changeRelease({ globalEnabled: false }, false) : setConfirm('global')} />
    </div>
    {(releasePaused || policy.mode === 'drill') && <div className="dt-mac-row-head dt-release-paused">
      {policy.mode === 'drill' ? '安全演练中，所有发送已暂停。' : <>
        <span>一键放行已暂停，设置已保留。</span>
        <button className="dt-mac-btn" disabled={!canSend} onClick={() => setConfirm('resume')}>恢复放行</button>
      </>}
    </div>}
    <div className="dt-release-search">
      <Glyph name="search" size={15} />
      <input type="search" aria-label="搜索会话" placeholder="搜索联系人或群聊，添加到名单" value={query}
        onChange={event => setQuery(event.target.value)} />
    </div>
    {search && <div className="dt-mac-list dt-release-results">
      {!matches.length && <div className="dt-mac-list-row">没有找到匹配的会话</div>}
      {matches.map(({ id }) => <div className="dt-mac-list-row" key={id}>
        <span className="dt-mac-list-name" title={name(id)}>{name(id)}</span>
        {!rules.whitelist.includes(id) && move(id, 'whitelist', '加入')}
        {!rules.blacklist.includes(id) && move(id, 'blacklist', '加入')}
      </div>)}
    </div>}
    {section('whitelist')}
    {section('blacklist')}
    <hr className="dt-mac-divider" />
    <p className="dt-mac-subhead">已屏蔽会话（{blocked.length}）</p>
    {!blocked.length ? <p className="dt-mac-hint">当前没有已屏蔽的会话。</p> : <div className="dt-mac-list">
      {blocked.map(({ id }) => <div className="dt-mac-list-row" key={id}>
        <span className="dt-mac-list-name">{name(id)}</span>
        <button className="dt-mac-btn" disabled={busy} onClick={() => policy.block(id, false)}>恢复</button>
      </div>)}
    </div>}
    {confirm && <ReleaseConfirm close={() => setConfirm(undefined)}
      title={confirm === 'global' ? '开启全局一键放行？' : '按当前设置恢复一键放行？'}
      disabled={!canSend || (confirm === 'resume') !== releasePaused}
      confirm={() => changeRelease(confirm === 'global' ? { globalEnabled: true } : { resume: true }, true)} />}
  </div>
}
