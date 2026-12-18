import { useState, type FormEvent } from 'react'
import type { ImResponses } from '../../app/im-http.ts'

type HistoryResponse = ImResponses['GET memory/snapshots']

const TOPIC_SLUG_RE = /^[a-z0-9-]{1,32}$/

function formatWhen(timestamp: number): string {
  const date = new Date(timestamp)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (date.toDateString() === now.toDateString()) return `今天 ${hm}`
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${hm}`
}

export function HistoryModal({ data, busy, onClose, onRestore }: {
  data?: HistoryResponse
  busy: boolean
  onClose: () => void
  onRestore: (snapshotId: string) => Promise<void>
}) {
  return <div className="m-overlay" data-testid="history-overlay" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="m-dialog" role="dialog" aria-modal="true" aria-label="历史版本">
      <div className="m-dialog-head">
        <h3>历史版本</h3>
        <button className="m-icon-sm" type="button" aria-label="关闭" onClick={onClose}>✕</button>
      </div>
      <div className="m-dialog-body" data-testid="history-list">
        {!data ? <div className="mem-empty">读取中…</div>
          : !data.items.length ? <div className="mem-empty">还没有历史版本记录。</div>
          : data.items.map((item, index) => <div key={item.id} className="m-timeline-row">
            <div className="m-tl-info">
              <span className="m-tl-title">{item.summary}</span>
              <span className="m-tl-time tnum">{formatWhen(item.at)}</span>
            </div>
            {index === 0 || item.revision === data.revision
              ? <span className="m-tl-now">当前</span>
              : <button className="m-btn sm" type="button" data-testid={`restore-${item.id}`} disabled={busy}
                onClick={() => void onRestore(item.id)}>恢复此版本</button>}
          </div>)}
      </div>
    </div>
  </div>
}

export function NewTopicModal({ existing, busy, onClose, onCreate }: {
  existing: readonly string[]
  busy: boolean
  onClose: () => void
  onCreate: (file: string) => Promise<void>
}) {
  const [raw, setRaw] = useState('')
  const slug = raw.trim().toLowerCase().replace(/\.md$/i, '')
  const file = slug ? `${slug}.md` : ''
  const invalid = !!slug && !TOPIC_SLUG_RE.test(slug)
  const duplicate = !!file && existing.includes(file)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!slug || invalid || duplicate || busy) return
    await onCreate(file)
  }

  return <div className="m-overlay" data-testid="new-note-overlay" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <form className="m-dialog" role="dialog" aria-modal="true" aria-label="新建详细笔记" onSubmit={event => void submit(event)}>
      <div className="m-dialog-head">
        <h3>新建详细笔记</h3>
        <button className="m-icon-sm" type="button" aria-label="关闭" onClick={onClose}>✕</button>
      </div>
      <div className="m-dialog-body">
        <div className="m-field">
          <label htmlFor="new-note-title">文件名</label>
          <input id="new-note-title" type="text" autoFocus data-testid="new-note-title"
            placeholder="例如：people.md、projects.md、clients.md" value={raw} disabled={busy}
            onChange={event => setRaw(event.target.value)} />
          {invalid ? <span className="m-field-error">仅支持小写字母、数字与连字符（1-32 位），例如 clients.md</span>
            : duplicate ? <span className="m-field-error">已存在 {file}</span>
            : <span className="m-field-hint">将保存为 {file ? `memory/${file}` : 'memory/<name>.md'}</span>}
        </div>
      </div>
      <div className="m-dialog-foot">
        <button className="m-btn" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="m-btn primary" type="submit" data-testid="submit-new-note" disabled={busy || !slug || invalid || duplicate}>创建</button>
      </div>
    </form>
  </div>
}
