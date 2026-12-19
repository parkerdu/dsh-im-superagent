import { useEffect, useState } from 'react'
import { usePoll } from '../api.ts'
import { useAction, usePanel } from '../provider.tsx'
import { EntriesView, MdProse } from './views.tsx'

type ViewState = 'soul' | 'memory' | `topic:${string}`

function NavIcon({ kind }: { kind: 'soul' | 'memory' | 'note' | 'clock' }) {
  if (kind === 'soul') return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="5.2" r="2.6" stroke="currentColor" strokeWidth="1.35" />
    <path d="M3.2 13.4c.7-2.4 2.5-3.6 4.8-3.6s4.1 1.2 4.8 3.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
  </svg>
  if (kind === 'memory') return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M3 4.2h10M3 8h10M3 11.8h6.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  </svg>
  if (kind === 'note') return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4.2 2.2h4.8l3.2 3.2v8.4a.8.8 0 01-.8.8H4.2a.8.8 0 01-.8-.8V3a.8.8 0 01.8-.8z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <path d="M8.8 2.2v3.3h3.4" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
  </svg>
  if (kind === 'clock') return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M8 5v3.2l2.1 1.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
  return null
}

export function MemoryCenterPage({ initialView }: { initialView?: string }) {
  const { im, notify } = usePanel()
  const resolved: ViewState = initialView === 'soul' ? 'soul'
    : initialView?.startsWith('topic:') ? initialView as ViewState : 'memory'
  const [view, setView] = useState<ViewState>(resolved)
  const [search, setSearch] = useState('')
  useEffect(() => { setView(resolved); setSearch('') }, [resolved])
  const account = usePoll(() => im('GET memory/account'), [im], 5000)
  const data = account.data
  const file = view.startsWith('topic:') ? view.slice(6) : ''
  const exists = data?.topics.some(item => item.file === file)
  const topic = usePoll(() => exists ? im('GET memory/topics/:topic', { topic: file }) : Promise.resolve(undefined),
    [im, file, exists, data?.revision], 5000)
  const mutate = useAction(async (id?: string) => {
    if (id) {
      await im('DELETE memory/entries/:id', { id, body: { baseRevision: data?.revision } })
      notify('已移至历史归档')
    } else {
      await im('POST memory/organize', { body: { baseRevision: data?.revision } })
      notify('记忆已整理')
    }
  }, { reload: account.reload })
  const select = (next: ViewState) => { setView(next); setSearch('') }
  const nav = (id: ViewState, icon: Parameters<typeof NavIcon>[0]['kind'], title: string, label: string) =>
    <button key={id} className={'m-nav-item' + (view === id ? ' active' : '')} aria-current={view === id ? 'page' : undefined}
      type="button" data-testid={'nav-' + id.replace('topic:', 'note-')} title={label} onClick={() => select(id)}>
      <NavIcon kind={icon} /><span className="m-nav-label-txt">{title}</span>
      {id === 'memory' && <span className="m-nav-count tnum">{data?.entries.length ?? 0}</span>}
    </button>
  const archive = file === 'archive.md'
  const title = view === 'soul' ? '灵魂' : view === 'memory' ? '长期记忆' : archive ? '历史归档' : file
  const path = view === 'soul' ? 'SOUL.md' : view === 'memory' ? 'MEMORY.md' : 'memory/' + file
  const query = search.trim().toLowerCase()
  const raw = view === 'soul' ? data?.soul.raw : topic.data?.file === file ? topic.data.content : ''
  const content = (raw ?? '').split('\n').filter(line => line.toLowerCase().includes(query)).join('\n')
  return <div className="im-app"><div className="im-stage">
    <div className="mem-app" data-testid="memory-center">
      <aside className="m-sidebar" aria-label="记忆目录">
        <div className="m-acct-row"><span className="m-avatar">{data?.account?.name?.slice(0, 1) || '记'}</span>
          <span className="m-acct-name">账号记忆</span><span className="m-acct-sub">钉钉</span></div>
        <div className="m-nav-group">
          {nav('soul', 'soul', '灵魂 SOUL.md', 'SOUL.md')}
          {nav('memory', 'memory', '长期记忆 MEMORY.md', 'MEMORY.md')}
        </div>
        <div className="m-nav-sep" /><div className="m-sec-head">主题笔记</div>
        <div className="m-nav-group">{data?.topics.filter(item => item.file !== 'archive.md')
          .map(item => nav(`topic:${item.file}`, 'note', item.file, item.summary || item.file))}</div>
        <div className="m-sidebar-spacer" />
        {nav('topic:archive.md', 'clock', '历史归档 archive.md', 'memory/archive.md')}
      </aside>
      <main className="m-canvas" aria-live="polite">
        {(account.error || (file && topic.error)) && <p role="alert">无法读取记忆，请检查服务连接。</p>}
        {data && <div className="m-doc">
          <header className="m-doc-head">
            <div className="m-doc-title-wrap"><h2 className="m-doc-title">{title}</h2>
              <span className="m-file-meta">{path} · {archive ? '仅供查阅' : '全钉钉账号生效'}</span>
              <span className="m-doc-sub">{data.lastMaintenance ? '上次整理 ' + new Date(data.lastMaintenance).toLocaleString() : '尚未整理'}</span>
            </div>
            <button className="m-btn" disabled={mutate.busy} onClick={() => void mutate.run()}>立即整理</button>
          </header>
          <div className="mem-toolbar"><label className="m-search">
            <input type="search" value={search} placeholder="搜索当前内容" aria-label="搜索当前内容" onChange={e => setSearch(e.target.value)} />
          </label></div>
          {view === 'memory' ? <EntriesView entries={data.entries} query={query} busy={mutate.busy}
            forget={id => void mutate.run(id)} open={name => select(`topic:${name}`)} />
            : <MdProse text={content} />}
        </div>}
      </main>
    </div>
  </div></div>
}
