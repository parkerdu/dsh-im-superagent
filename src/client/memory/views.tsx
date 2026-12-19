import { Fragment } from 'react'
import type { ImResponses } from '../../app/im-http.ts'

export type AccountView = ImResponses['GET memory/account']
export type MemoryRow = AccountView['entries'][number]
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

export function MdProse({ text }: { text: string }) {
  const blocks: { kind: 'h' | 'p' | 'ul'; items: string[] }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/<!--.*?-->/g, '').trim()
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
  if (!blocks.length) return <div className="mem-empty">暂无内容</div>
  return <div className="md-prose">
    {blocks.map((block, i) => block.kind === 'h' ? <h3 key={i}>{block.items[0]}</h3>
      : block.kind === 'ul' ? <ul key={i}>{block.items.map((item, j) => <li key={j}>{item}</li>)}</ul>
      : <p key={i}>{block.items[0]}</p>)}
  </div>
}

export function EntriesView({ entries, busy, query, forget, open }: {
  entries: MemoryRow[]; busy: boolean; query: string; forget: (id: string) => void; open: (file: string) => void
}) {
  const rows = entries.filter(item => [item.date, item.text, item.topic].some(v => v?.toLowerCase().includes(query)))
  if (!rows.length) return <div className="mem-empty">{query ? '没有匹配的记忆' : '助手会在这里记录你的偏好与约定。'}</div>
  return <div className="mem-list">{rows.map(item => <div className="mem-row" key={item.id}>
    <time className="mem-date" title={item.date}>{shortDate(item.date)}</time>
    <div className="mem-main">{highlight(item.text, query)}
      {item.topic && <button className="mem-ref" onClick={() => open(item.topic!)}>↗ {item.topic}</button>}
    </div>
    <button className="m-btn sm ghost-danger" disabled={busy} onClick={() => forget(item.id)} title="移至历史归档">忘却</button>
  </div>)}</div>
}
