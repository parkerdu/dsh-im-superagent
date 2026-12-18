import { useState } from 'react'
import type { ImResponses } from '../../app/im-http.ts'
import { usePoll } from '../api.ts'
import { Button, Modal } from '../controls.tsx'
import { useAction, usePanel } from '../provider.tsx'
import { Glyph } from './glyph.tsx'
import { Toggle } from './shared.tsx'

type Skill = ImResponses['GET im/:channel/skills']['items'][number]
type Selection = { sourcePath: string; name?: string; description?: string; id?: string }

export function SkillPreview({ close, invoked }: { close: () => void; invoked?: string[] }) {
  const { im } = usePanel()
  const { data, error } = usePoll(() => im('GET im/:channel/skills'), [im])
  return <Modal open title="拟稿 Worker 技能注入预览" closeLabel="关闭" onClose={close}
    footer={<Button variant="primary" onClick={close}>关闭</Button>}>
    {error ? <p role="alert">读取技能失败</p> : !data ? '读取中…' : <>
      {invoked && <p>本次调用 · {invoked.map(id => data.items.find(item => item.id === id)?.name ?? (id.startsWith('dsh-superagent-') ? id : '引用已移除')).join('、')}</p>}
      <p>渐进式披露 · {data.preview.total} 条元数据 · 约 {data.approxTokens} tokens</p>
      <pre className="dt-pre">{data.preview.xml}</pre>
    </>}
  </Modal>
}

export function Skills() {
  const { im, notify } = usePanel()
  const poll = usePoll(() => im('GET im/:channel/skills'), [im])
  const [preview, setPreview] = useState(false)
  const [selection, setSelection] = useState<Selection>()
  const [summary, setSummary] = useState<Skill>()
  const items = poll.data?.items ?? []
  const pick = useAction(async (id?: string) => {
    const item = await im('POST im/:channel/skills/pick-local', { body: { kind: 'file' } })
    if ('sourcePath' in item) setSelection({ ...item, id })
  })
  const update = useAction(async (action: () => Promise<unknown>) => {
    await action()
    await poll.reload()
  })
  const save = async () => {
    if (!selection?.sourcePath.trim()) return
    const { id, sourcePath } = selection
    const body = { sourcePath: sourcePath.trim(), enabled: true }
    if (await update.run(() => id ? im('PATCH im/:channel/skills/:id', { id, body }) : im('POST im/:channel/skills', { body }))) {
      setSelection(undefined)
    }
  }
  const disabled = pick.busy || update.busy
  return <div className="dt-mac-stack">
    <p className="dt-mac-hint">仅保存本地 SKILL.md 引用与元数据，拟稿时按需渐进式读取正文。</p>
    <div className="dt-mac-btn-row">
      <button type="button" className="dt-mac-btn primary" disabled={disabled} onClick={() => pick.run()}>
        <Glyph name="folder" size={14} />从 Finder 选择本地 SKILL.md…
      </button>
      <button type="button" className="dt-mac-btn" disabled={disabled} onClick={() => setSelection({ sourcePath: '' })}>手动输入路径</button>
      <button type="button" className="dt-mac-btn" onClick={() => setPreview(true)}>
        <Glyph name="bolt" size={13} />预览拟稿 Worker 技能注入
      </button>
    </div>
    <hr className="dt-mac-divider" />
    <p className="dt-mac-subhead">已引用技能（{items.length}）</p>
    {poll.error ? <p className="dt-error" role="alert">读取引用失败</p>
      : !items.length && <p className="dt-mac-hint">{poll.data ? '尚未添加本地 SKILL.md 引用。' : '读取中…'}</p>}
    {items.map(item => {
      const { id, name, enabled, sourcePath, description, status } = item
      const missing = status === 'missing'
      return <div className={'sk-card' + (missing ? ' missing' : '')} key={id}>
        <div className="sk-card-top">
          <span className="sk-name" title={name}>{name}</span>
          <span className={'sk-st ' + (missing ? 'err' : enabled ? 'on' : '')}>● {missing ? '文件缺失' : enabled ? '已生效' : '已停用'}</span>
          <Toggle label={name} checked={!missing && enabled} disabled={missing || disabled}
            toggle={() => update.run(() => im('PATCH im/:channel/skills/:id', { id, body: { enabled: !enabled } }))} />
        </div>
        <div className="sk-desc" title={description}>{description}</div>
        <div className="sk-path" title={sourcePath}>{sourcePath}</div>
        <div className="sk-card-foot">
          <button type="button" className="im-chip" onClick={() => setSummary(item)}>查看注入摘要</button>
          {missing && <button type="button" className="im-chip primary" disabled={disabled} onClick={() => pick.run(id)}>重新定位</button>}
          <button type="button" className="im-chip danger-soft" disabled={disabled} onClick={() => update.run(async () => {
            await im('DELETE im/:channel/skills/:id', { id }); notify('已移除引用，原文件保留')
          })}>移除引用</button>
        </div>
      </div>
    })}
    {preview && <SkillPreview close={() => setPreview(false)} />}
    {summary && <Modal open title={summary.name} closeLabel="关闭" onClose={() => setSummary(undefined)}
      footer={<Button onClick={() => { setSummary(undefined); setPreview(true) }}>查看完整注入表</Button>}>
      <p>{summary.description}</p>{(!summary.enabled || summary.status === 'missing') && <p>当前未注入</p>}
    </Modal>}
    {selection && <Modal open title={selection.id ? '更新引用路径' : '添加本地技能引用'} closeLabel="关闭"
      onClose={() => !disabled && setSelection(undefined)} footer={<>
        <Button disabled={disabled} onClick={() => setSelection(undefined)}>取消</Button>
        <Button variant="primary" disabled={disabled || !selection.sourcePath.trim()} onClick={save}>{selection.id ? '更新引用' : '添加引用'}</Button>
      </>}>
      {selection.name && <><strong>{selection.name}</strong><p>{selection.description}</p></>}
      <input className="dt-textarea" aria-label="本地 SKILL.md 路径" placeholder="SKILL.md 文件或目录的绝对路径" value={selection.sourcePath}
        disabled={disabled} onChange={event => setSelection({ id: selection.id, sourcePath: event.target.value })} />
    </Modal>}
  </div>
}
