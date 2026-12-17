import { Activity } from './activity.tsx'
import { useState } from 'react'
import type { ImResponses } from '../../app/im-http.ts'
import { usePoll } from '../api.ts'
import { Button, Modal } from '../controls.tsx'
import { Toggle } from '../im/shared.tsx'
import { useAction, usePanel } from '../provider.tsx'

const categories = { 'proactive-dm': '主动私聊', 'dm-reply': '私聊回复', group: '群消息' }
type Category = keyof typeof categories
type Cards = ImResponses['GET memory/rules']
type Notes = ImResponses['GET memory/notes']
type History = ImResponses['GET memory/snapshots']
type Editor = { id?: string; revision: number; category: Category; text: string; title: string; checks: string }
type Reload = () => Promise<void>

function Preview({ scope, close }: { scope: string; close: () => void }) {
  const { im } = usePanel()
  const { data, error } = usePoll(() => im('GET memory/preview-injection', { query: { scope } }), [im, scope])
  return <Modal open title="分层上下文注入预览" closeLabel="关闭" onClose={close} footer={<Button variant="primary" onClick={close}>关闭</Button>}>
    {error ? <p role="alert">预览失败</p> : !data ? '读取中…' : <>
      <small>约 {data.approxTokens} tokens</small><pre className="dt-pre">{data.xml}</pre>
    </>}
  </Modal>
}

function Rules({ data, reload }: { data: Cards; reload: Reload }) {
  const { im, notify } = usePanel()
  const { scope, revision, rules } = data
  const [edit, set] = useState<Editor>()
  const mutate = useAction(async (action: () => Promise<unknown>) => {
    try { await action(); set(undefined) }
    finally { await reload() }
  })
  const save = () => mutate.run(async () => {
    if (!edit) return
    const body = { scope, baseRevision: edit.revision, category: edit.category, title: edit.title.trim() || undefined,
      text: edit.text, checks: edit.checks.split(/[，,\n]/).map(item => item.trim()).filter(Boolean) }
    const result = edit.id ? await im('PATCH memory/rules/:id', { id: edit.id, body }) : await im('POST memory/rules', { body })
    notify(edit.id && result.rule.id !== edit.id ? '已创建新规矩，原规矩仍保留' : '已保存规矩')
  })
  const disabled = mutate.busy || !!edit
  return <div data-testid="memory-center-rules">
    {edit && <section className="dt-inline-box">
      <label>分类<select value={edit.category} onChange={event => set({ ...edit, category: event.target.value as Category })}>
        {Object.entries(categories).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <input aria-label="规矩标题" placeholder="标题（可选）" value={edit.title} onChange={event => set({ ...edit, title: event.target.value })} />
      <textarea rows={4} aria-label="规矩正文" placeholder="写下工作规矩" maxLength={4000} value={edit.text} onChange={event => set({ ...edit, text: event.target.value })} />
      <input aria-label="确定性检查" placeholder="检查项用逗号分隔" value={edit.checks} onChange={event => set({ ...edit, checks: event.target.value })} />
      {edit.revision !== revision && <p role="alert">版本已更新，请保留修改并重新读取规矩。</p>}
      <div className="dt-draft-actions">
        <button className="dt-btn primary" disabled={mutate.busy || edit.revision !== revision || !edit.text.trim()} onClick={save}>保存</button>
        <button className="dt-btn" disabled={mutate.busy} onClick={() => set(undefined)}>取消</button>
        {edit.id && <small>改写正文将生成新规矩并保留原规矩。</small>}
      </div>
    </section>}
    {Object.entries(categories).map(([category, label]) => <section key={category}>
      <h3 className="sa-head">{label}<button className="im-chip" disabled={disabled} onClick={() =>
        set({ revision, category: category as Category, text: '', title: '', checks: '' })}>添加规矩</button></h3>
      <div className="sa-rules-grid">{rules.filter(rule => rule.category === category).map(rule =>
        <article className={'sa-rule' + (rule.enabled ? '' : ' off')} key={rule.id}>
          <div className="sa-rule-top"><span className="sa-rule-id" title={rule.id}>{rule.id.slice(0, 8)}</span>
            <span className="dt-gtag">{label}</span>
            <Toggle checked={rule.enabled} disabled={disabled} label={rule.title} toggle={() =>
              mutate.run(() => im('PATCH memory/rules/:id', { id: rule.id, body: { scope, baseRevision: revision, enabled: !rule.enabled } }))} />
          </div>
          <strong>{rule.title}</strong><div>{rule.text}</div>
          <div className="dt-quick-chips">{rule.checks.map(check => <span className="sa-check-tag" key={check}>✓ {check}</span>)}</div>
          <div className="dt-draft-actions"><button className="dt-btn" disabled={disabled} onClick={() =>
            set({ ...rule, revision, checks: rule.checks.join(', ') })}>编辑</button>
            <button className="dt-btn ghost" disabled={disabled} onClick={() =>
              mutate.run(() => im('DELETE memory/rules/:id', { id: rule.id, body: { scope, baseRevision: revision } }))}>删除</button>
          </div>
        </article>)}</div>
    </section>)}
  </div>
}

function Background({ data, reload }: { data: Notes; reload: Reload }) {
  const { im, notify } = usePanel()
  const { scope, revision, files, notes } = data
  const [file, select] = useState<Notes['files'][number]>('MEMORY.md')
  const [edit, set] = useState<{ value: string; revision: number }>()
  const action = useAction(async (organize: boolean) => {
    try {
      if (organize) await im('POST memory/organize', { body: { scope, baseRevision: revision } })
      else if (edit) await im('PUT memory/notes/:id', { id: file, body: { scope, baseRevision: edit.revision, content: edit.value } })
      set(undefined)
      notify(organize ? 'Steward 已整理背景记忆' : '已保存并生成快照')
    } finally { await reload() }
  })
  return <div data-testid="memory-center-notes" className="sa-notes-layout">
    <div className="sa-file-list">{files.map(name => <button key={name} disabled={!!edit || action.busy}
      className={'sa-file-btn' + (name === file ? ' active' : '')} onClick={() => select(name)}>{name}</button>)}
      <button className="im-chip primary" disabled={!!edit || action.busy} onClick={() => action.run(true)}>立即整理（Steward）</button>
    </div>
    <div><div className="sa-head"><strong>{file}</strong>
      {edit && <button className="dt-btn" disabled={action.busy} onClick={() => set(undefined)}>放弃修改</button>}
      <button className="dt-btn primary" disabled={action.busy || !edit || edit.revision !== revision} onClick={() => action.run(false)}>保存并生成快照</button>
    </div>
    {edit && edit.revision !== revision && <p role="alert">版本已更新，当前输入已保留。请复制后重新读取。</p>}
    <textarea className="sa-md-editor" aria-label={file} value={edit?.value ?? notes[file] ?? ''} maxLength={48000} disabled={action.busy}
      onChange={event => set({ value: event.target.value, revision: edit?.revision ?? revision })} /></div>
  </div>
}

function Snapshots({ data, reload }: { data: History; reload: Reload }) {
  const { im, notify } = usePanel()
  const rollback = useAction(async (snapshotId: string) => {
    try {
      const result = await im('POST memory/rollback', { body: { scope: data.scope, baseRevision: data.revision, snapshotId } })
      notify('已回滚，生成版本 v' + result.revision)
    } finally { await reload() }
  })
  return <div data-testid="memory-center-history"><table className="sa-table">
    <thead><tr><th>版本</th><th>时间</th><th>写入来源</th><th>变更摘要</th><th>操作</th></tr></thead>
    <tbody>{data.items.map(item => <tr key={item.id}>
      <td>v{item.revision}</td><td>{new Date(item.time).toLocaleString()}</td><td>{item.actor}</td><td>{item.summary}</td>
      <td>{item.revision === data.revision ? <span className="dt-state-tag done">当前生效</span>
        : <button className="dt-btn" disabled={rollback.busy} onClick={() => rollback.run(item.id)}>一键回滚</button>}</td>
    </tr>)}</tbody>
  </table>{!data.items.length && <p>当前作用域暂无快照</p>}</div>
}

function Workspace({ scope }: { scope: string }) {
  const { im } = usePanel()
  const [tab, set] = useState('工作规矩')
  const [preview, show] = useState(false)
  const { data, error, reload } = usePoll(async () => {
    const query = { scope }
    const [rules, notes, history] = await Promise.all([im('GET memory/rules', { query }), im('GET memory/notes', { query }),
      im('GET memory/snapshots', { query })])
    return { rules, notes, history }
  }, [im, scope])
  return <div className="sa-card">
    <header className="sa-head">
      <div className="dt-seg">{['工作规矩','背景记忆','版本与回滚'].map(name =>
        <button className={tab === name ? 'active' : ''} key={name} onClick={() => set(name)}>{name}</button>)}</div>
      <button className="im-chip primary" onClick={() => show(true)}>预览注入</button>
    </header>
    {error && <p role="alert">无法刷新当前记忆工作区，请检查服务连接。</p>}
    {data && (tab === '工作规矩' ? <Rules data={data.rules} reload={reload} />
      : tab === '背景记忆' ? <Background data={data.notes} reload={reload} /> : <Snapshots data={data.history} reload={reload} />)}
    {preview && <Preview scope={scope} close={() => show(false)} />}
  </div>
}

export function MemoryCenterPage({ conversation }: { conversation?: string }) {
  const { call } = usePanel()
  const [scope, set] = useState(conversation ? 'conv:' + conversation : 'dingtalk:default')
  const { data } = usePoll(() => call('GET dingtalk/conversations'), [call])
  return <div className="im-app"><div className="im-stage"><div className="sa-page"><div className="sa-inner">
    <header className="sa-head"><div><h2>Superagent 统一长期记忆中心</h2><small>Steward 仅整理背景记忆，工作规矩由你管理。</small></div>
      <select aria-label="记忆作用域" value={scope} onChange={event => set(event.target.value)}>
        <option value="dingtalk:default">钉钉 · 个人账号</option><option value="shared">跨渠道共享 (shared)</option>
        {data?.items.map(item => <option key={item.id} value={'conv:' + item.id}>{item.title}</option>)}
      </select>
    </header>
    <Workspace key={JSON.stringify([data?.profile, scope])} scope={scope} />
    {data?.profile && scope.startsWith('conv:') && <Activity key={JSON.stringify([data.profile, scope])} profile={data.profile} conversation={scope.slice(5)} />}
  </div></div></div></div>
}
