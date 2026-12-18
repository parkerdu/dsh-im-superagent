import { Fragment, useEffect, useState, type FormEvent } from 'react'
import type { ImResponses } from '../../app/im-http.ts'

export type AccountView = ImResponses['GET memory/account']
export type MemoryRow = AccountView['entries'][number]
export type TopicItem = AccountView['topics'][number]

const SOUL_SKELETON = `# 灵魂

## 我是谁
我是你在钉钉上的个人协作分身，协助起草排期同步、进展反馈与日常沟通。

## 工作方式
- 结论先行，像熟悉业务的同事那样自然沟通。

## 绝不越界
- 未经明确确认，绝不口头承诺上线日期、赔偿方案或商业折扣。
`

const shortDate = (date: string) => (date.length >= 10 ? date.slice(5) : date)

function highlight(text: string, query: string) {
  if (!query) return text
  const lower = query.toLowerCase()
  const parts: (string | { hit: string })[] = []
  let rest = text
  while (rest) {
    const idx = rest.toLowerCase().indexOf(lower)
    if (idx < 0) { parts.push(rest); break }
    if (idx > 0) parts.push(rest.slice(0, idx))
    parts.push({ hit: rest.slice(idx, idx + query.length) })
    rest = rest.slice(idx + query.length)
  }
  return parts.map((part, i) => typeof part === 'string' ? <Fragment key={i}>{part}</Fragment> : <mark key={i}>{part.hit}</mark>)
}

function MdProse({ text }: { text: string }) {
  const blocks: { kind: 'h' | 'p' | 'ul'; items: string[] }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^#{1,3}\s+/.test(line)) {
      blocks.push({ kind: 'h', items: [line.replace(/^#{1,3}\s+/, '').trim()] })
    } else if (/^[-*]\s+/.test(line)) {
      const prev = blocks.at(-1)
      if (prev?.kind === 'ul') prev.items.push(line.slice(2).trim())
      else blocks.push({ kind: 'ul', items: [line.slice(2).trim()] })
    } else {
      blocks.push({ kind: 'p', items: [line] })
    }
  }
  if (!blocks.length) return <div className="mem-empty">这篇笔记还是空的，点击右上角「编辑」开始记录。</div>
  return <div className="md-prose">
    {blocks.map((block, i) => block.kind === 'h' ? <h3 key={i}>{block.items[0]}</h3>
      : block.kind === 'ul' ? <ul key={i}>{block.items.map((item, j) => <li key={j}>{item}</li>)}</ul>
      : <p key={i}>{block.items[0]}</p>)}
  </div>
}

export function SoulView({ account, busy, onSave, onConfirmProposal }: {
  account: AccountView
  busy: boolean
  onSave: (raw: string) => Promise<void>
  onConfirmProposal: (proposalId: string) => Promise<void>
}) {
  const { soul, proposals } = account
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(soul.raw)

  useEffect(() => {
    if (!editing) setDraft(soul.raw)
  }, [soul.raw, editing])

  const startEdit = () => {
    setDraft(soul.raw.trim() ? soul.raw : SOUL_SKELETON)
    setEditing(true)
  }
  const save = async () => {
    if (!draft.trim()) return
    await onSave(draft)
    setEditing(false)
  }

  return <article className="m-doc">
    <header className="m-doc-head">
      <div className="m-doc-title-wrap">
        <div className="m-doc-title-row">
          <h1 className="m-doc-title">灵魂</h1>
          <span className="m-file-meta">SOUL.md · 全钉钉账号生效</span>
        </div>
        <p className="m-doc-sub">定义助手如何替你沟通、遵循哪些原则与绝不越界的底线。</p>
      </div>
      <div className="m-doc-actions">
        {editing ? <>
          <button className="m-btn" type="button" disabled={busy} onClick={() => setEditing(false)}>取消</button>
          <button className="m-btn primary" type="button" data-testid="save-soul-btn" disabled={busy || !draft.trim()} onClick={() => void save()}>保存</button>
        </> : <button className="m-btn" type="button" data-testid="edit-soul-btn" disabled={busy} onClick={startEdit}>编辑</button>}
      </div>
    </header>

    {!editing && proposals.map(item => <section key={item.proposalId} className="soul-proposal" data-testid="soul-proposal-card">
      <div className="soul-proposal-head">
        <span>待确认的灵魂更新提议</span>
        <button className="m-btn primary sm" type="button" disabled={busy} onClick={() => void onConfirmProposal(item.proposalId)}>确认写入灵魂</button>
      </div>
      <p className="soul-proposal-rule">+ {item.addedRule}</p>
    </section>)}

    {editing ? <textarea className="md-textarea" data-testid="soul-textarea" aria-label="编辑灵魂" value={draft} disabled={busy}
      onChange={event => setDraft(event.target.value)} />
      : !soul.raw.trim() ? <div className="mem-empty" data-testid="soul-reading">
        还没有编写灵魂，点击右上角「编辑」定义助手的身份、工作方式与绝不越界的底线。
      </div> : <div className="soul-body" data-testid="soul-reading">
        {soul.identity && <section className="soul-section">
          <h2 className="soul-h">我是谁</h2>
          <p className="soul-prose">{soul.identity}</p>
        </section>}
        {!!soul.principles.length && <section className="soul-section">
          <h2 className="soul-h">工作方式</h2>
          <ul className="soul-list">{soul.principles.map((item, i) => <li key={i}>{item}</li>)}</ul>
        </section>}
        {!!soul.neverRules.length && <section className="soul-section">
          <h2 className="soul-h">绝不越界</h2>
          <ul className="soul-never">{soul.neverRules.map((item, i) => <li key={i}>{item}</li>)}</ul>
        </section>}
      </div>}
  </article>
}

export function EntriesView({ account, busy, flashId, onAdd, onEdit, onForget, onOrganize, onOpenTopic }: {
  account: AccountView
  busy: boolean
  flashId?: string
  onAdd: (text: string, topic?: string) => Promise<void>
  onEdit: (id: string, text: string) => Promise<void>
  onForget: (id: string) => Promise<void>
  onOrganize: () => Promise<void>
  onOpenTopic: (file: string) => void
}) {
  const [search, setSearch] = useState('')
  const [adding, setAdding] = useState(false)
  const [newText, setNewText] = useState('')
  const [newTopic, setNewTopic] = useState('')
  const [editingId, setEditingId] = useState<string>()
  const [editDraft, setEditDraft] = useState('')

  const q = search.trim()
  const lower = q.toLowerCase()
  const filtered = account.entries.filter(item => !lower
    || item.text.toLowerCase().includes(lower)
    || item.date.includes(lower)
    || (item.topic?.toLowerCase().includes(lower) ?? false))

  const submitAdd = async (event: FormEvent) => {
    event.preventDefault()
    if (!newText.trim() || busy) return
    await onAdd(newText.trim(), newTopic || undefined)
    setNewText('')
    setNewTopic('')
    setAdding(false)
  }

  const saveEdit = async (id: string) => {
    if (!editDraft.trim() || busy) return
    await onEdit(id, editDraft.trim())
    setEditingId(undefined)
  }

  return <article className="m-doc">
    <header className="m-doc-head">
      <div className="m-doc-title-wrap">
        <div className="m-doc-title-row">
          <h1 className="m-doc-title">长期记忆</h1>
          <span className="m-file-meta">MEMORY.md</span>
        </div>
        <p className="m-doc-sub">一行一条，全钉钉账号通用。细节过长时可拆入左侧详细笔记。</p>
      </div>
      <div className="m-doc-actions">
        <button className="m-btn" type="button" data-testid="btn-tidy-memory" disabled={busy} onClick={() => void onOrganize()}>整理记忆</button>
        <button className="m-btn primary" type="button" data-testid="btn-add-mem" disabled={busy} onClick={() => setAdding(true)}>+ 记一条</button>
      </div>
    </header>

    <div className="mem-toolbar">
      <div className="m-search">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="7.2" cy="7.2" r="4.6" stroke="currentColor" strokeWidth="1.35" />
          <path d="M10.8 10.8L13.8 13.8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
        </svg>
        <input type="search" data-testid="mem-search" placeholder="搜索记忆…" aria-label="搜索记忆" value={search}
          onChange={event => setSearch(event.target.value)} />
        {search && <button className="m-clear-btn" type="button" aria-label="清空搜索" onClick={() => setSearch('')}>×</button>}
      </div>
    </div>

    {adding && <form className="mem-composer" data-testid="mem-add-form" onSubmit={event => void submitAdd(event)}>
      <input type="text" autoFocus data-testid="mem-new-input" aria-label="新增长期记忆"
        placeholder="记下一条事实、偏好或协作习惯，按回车保存…" value={newText} disabled={busy}
        onChange={event => setNewText(event.target.value)} />
      <div className="mem-composer-foot">
        <select className="mem-topic-select" data-testid="mem-new-note" aria-label="关联详细笔记" value={newTopic} disabled={busy}
          onChange={event => setNewTopic(event.target.value)}>
          <option value="">不关联详细笔记</option>
          {account.topics.map(item => <option key={item.file} value={item.file}>关联：{item.file}</option>)}
        </select>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="m-btn sm" type="button" disabled={busy} onClick={() => setAdding(false)}>取消</button>
          <button className="m-btn primary sm" type="submit" data-testid="submit-new-mem" disabled={busy || !newText.trim()}>保存</button>
        </div>
      </div>
    </form>}

    <div className="mem-list" data-testid="mem-list">
      {!filtered.length ? <div className="mem-empty">{q ? '没有找到匹配的记忆，换个关键词试试。' : '还没有长期记忆，点击右上角「+ 记一条」开始记录。'}</div>
        : filtered.map(item => {
          const editing = editingId === item.id
          return <div key={item.id} className={'mem-row' + (flashId === item.id ? ' is-new' : '')} data-testid={`mem-row-${item.id}`}>
            <span className="mem-date tnum" title={item.date}>{shortDate(item.date)}</span>
            {editing ? <div className="mem-edit-row">
              <input type="text" autoFocus data-testid="mem-edit-input" aria-label="编辑记忆" value={editDraft} disabled={busy}
                onChange={event => setEditDraft(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter') void saveEdit(item.id); if (event.key === 'Escape') setEditingId(undefined) }} />
              <button className="m-btn primary sm" type="button" data-testid="save-mem-edit" disabled={busy || !editDraft.trim()} onClick={() => void saveEdit(item.id)}>保存</button>
              <button className="m-btn sm" type="button" disabled={busy} onClick={() => setEditingId(undefined)}>取消</button>
            </div> : <>
              <div className="mem-main">
                <span>{highlight(item.text, q)}</span>
                {item.topic && <button className="mem-ref mono" type="button" data-testid={`ref-note-${item.topic}`}
                  title={`打开 memory/${item.topic}`} onClick={() => onOpenTopic(item.topic!)}>↗ {item.topic}</button>}
              </div>
              <div className="mem-actions">
                <button className="m-btn ghost sm" type="button" data-testid={`edit-mem-${item.id}`} disabled={busy}
                  onClick={() => { setEditingId(item.id); setEditDraft(item.text) }}>编辑</button>
                <button className="m-btn ghost-danger sm" type="button" data-testid={`forget-mem-${item.id}`} disabled={busy}
                  onClick={() => void onForget(item.id)}>遗忘</button>
              </div>
            </>}
          </div>
        })}
    </div>
  </article>
}

export function TopicView({ file, content, entries, busy, initialEditing, onSave, onDelete, onJumpEntry }: {
  file: string
  content: string
  entries: MemoryRow[]
  busy: boolean
  initialEditing?: boolean
  onSave: (file: string, content: string) => Promise<void>
  onDelete: (file: string) => Promise<void>
  onJumpEntry: (id: string) => void
}) {
  const [editing, setEditing] = useState(!!initialEditing)
  const [draft, setDraft] = useState(content)
  useEffect(() => { setDraft(content); setEditing(!!initialEditing) }, [file, content, initialEditing])

  const backlinks = entries.filter(item => item.topic === file)
  const save = async () => {
    await onSave(file, draft)
    setEditing(false)
  }

  return <article className="m-doc">
    <header className="m-doc-head">
      <div className="m-doc-title-wrap">
        <div className="m-doc-title-row">
          <h1 className="m-doc-title mono">{file}</h1>
          <span className="m-file-meta">memory/{file} · 由长期记忆按需引用</span>
        </div>
      </div>
      <div className="m-doc-actions">
        {editing ? <>
          <button className="m-btn" type="button" disabled={busy} onClick={() => { setDraft(content); setEditing(false) }}>取消</button>
          <button className="m-btn primary" type="button" data-testid="save-note-btn" disabled={busy} onClick={() => void save()}>保存</button>
        </> : <>
          <button className="m-btn ghost-danger" type="button" data-testid="delete-note-btn" disabled={busy} onClick={() => void onDelete(file)}>删除</button>
          <button className="m-btn" type="button" data-testid="edit-note-btn" disabled={busy} onClick={() => setEditing(true)}>编辑</button>
        </>}
      </div>
    </header>

    {editing ? <textarea className="md-textarea" data-testid="note-textarea" aria-label={`编辑 ${file}`} value={draft} disabled={busy}
      onChange={event => setDraft(event.target.value)} />
      : <div data-testid="note-reading"><MdProse text={content} /></div>}

    {!editing && !!backlinks.length && <section className="backlinks">
      <div className="backlinks-title">在长期记忆中被引用（{backlinks.length}）</div>
      {backlinks.map(item => <button key={item.id} className="backlink-item" type="button" onClick={() => onJumpEntry(item.id)}>
        <span className="mono tnum" style={{ fontSize: 11.5, color: 'var(--m-muted)' }}>{shortDate(item.date)}</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.text}</span>
      </button>)}
    </section>}
  </article>
}
