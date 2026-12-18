import { useEffect, useState } from 'react'
import { usePoll } from '../api.ts'
import { useAction, usePanel } from '../provider.tsx'
import { HistoryModal, NewTopicModal } from './modals.tsx'
import { EntriesView, SoulView, TopicView } from './views.tsx'

type ViewState = 'soul' | 'memory' | `topic:${string}`

function NavIcon({ kind }: { kind: 'soul' | 'memory' | 'note' | 'clock' | 'plus' }) {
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
  return <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
}

export function MemoryCenterPage({ initialView }: { initialView?: string }) {
  const { im, notify } = usePanel()
  const resolved: ViewState = initialView === 'soul' ? 'soul'
    : initialView?.startsWith('topic:') ? initialView as ViewState : 'memory'
  const [view, setView] = useState<ViewState>(resolved)
  const [notesOpen, setNotesOpen] = useState(true)
  const [modal, setModal] = useState<'history' | 'new-note'>()
  const [flashId, setFlashId] = useState<string>()
  const [createdTopic, setCreatedTopic] = useState<string>()

  useEffect(() => {
    if (initialView === 'soul') setView('soul')
    else if (initialView?.startsWith('topic:')) setView(initialView as ViewState)
  }, [initialView])

  const accountPoll = usePoll(() => im('GET memory/account'), [im], 5000)
  const activeTopic = view.startsWith('topic:') ? view.slice(6) : undefined
  const topicPoll = usePoll(
    () => activeTopic ? im('GET memory/topics/:topic', { topic: activeTopic }) : Promise.resolve(undefined),
    [im, activeTopic],
    5000,
  )
  const historyPoll = usePoll(
    () => modal === 'history' ? im('GET memory/snapshots') : Promise.resolve(undefined),
    [im, modal],
    5000,
  )

  useEffect(() => {
    if (!modal) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setModal(undefined) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [modal])

  const reloadAll = async () => {
    await Promise.all([accountPoll.reload(), activeTopic ? topicPoll.reload() : Promise.resolve(), modal === 'history' ? historyPoll.reload() : Promise.resolve()])
  }

  const mutate = useAction(async (work: () => Promise<void>) => {
    await work()
  }, { reload: reloadAll })

  const data = accountPoll.data
  const accountName = data?.account?.name?.trim() || ''
  const avatarChar = accountName ? Array.from(accountName)[0]! : '记'

  const saveSoul = async (raw: string) => {
    await mutate.run(async () => {
      await im('PUT memory/soul', { body: { raw, baseRevision: data?.revision } })
      notify('已保存灵魂')
    })
  }

  const confirmProposal = async (proposalId: string) => {
    await mutate.run(async () => {
      await im('POST memory/soul/confirm', { body: { proposalId, baseRevision: data?.revision } })
      notify('已更新灵魂')
    })
  }

  const addEntry = async (text: string, topic?: string) => {
    await mutate.run(async () => {
      const result = await im('POST memory/entries', { body: { text, ...(topic ? { topic } : {}), baseRevision: data?.revision } })
      setFlashId(result.entry.id)
      notify('已记住')
    })
  }

  const editEntry = async (id: string, text: string) => {
    await mutate.run(async () => {
      const result = await im('PATCH memory/entries/:id', { id, body: { text, baseRevision: data?.revision } })
      setFlashId(result.entry.id)
      notify('已保存')
    })
  }

  const forgetEntry = async (id: string) => {
    await mutate.run(async () => {
      await im('DELETE memory/entries/:id', { id, body: { baseRevision: data?.revision } })
      notify('已遗忘该记忆')
    })
  }

  const organize = async () => {
    await mutate.run(async () => {
      const result = await im('POST memory/organize', { body: { baseRevision: data?.revision } })
      const removed = result.stats.deduplicatedEntries
      notify(removed > 0 ? `已整理 ${removed} 条重复记忆` : '已完成记忆整理')
    })
  }

  const createTopic = async (file: string) => {
    await mutate.run(async () => {
      const heading = file.replace(/\.md$/, '')
      await im('PUT memory/topics/:topic', { topic: file, body: { content: `## ${heading}\n- \n`, baseRevision: data?.revision } })
      setModal(undefined)
      setNotesOpen(true)
      setCreatedTopic(file)
      setView(`topic:${file}`)
      notify(`已创建 ${file}`)
    })
  }

  const saveTopic = async (file: string, content: string) => {
    await mutate.run(async () => {
      await im('PUT memory/topics/:topic', { topic: file, body: { content, baseRevision: data?.revision } })
      setCreatedTopic(undefined)
      notify('已保存')
    })
  }

  const deleteTopic = async (file: string) => {
    await mutate.run(async () => {
      await im('DELETE memory/topics/:topic', { topic: file, body: { baseRevision: data?.revision } })
      setView('memory')
      notify(`已删除 ${file}`)
    })
  }

  const restoreSnapshot = async (snapshotId: string) => {
    await mutate.run(async () => {
      await im('POST memory/rollback', { body: { snapshotId, baseRevision: data?.revision ?? 0 } })
      setModal(undefined)
      notify('已恢复到所选版本')
    })
  }

  return <div className="im-app"><div className="im-stage">
    <div className="mem-app" data-testid="memory-center">
      <aside className="m-sidebar" aria-label="记忆目录">
        <div className="m-acct-row" title={accountName ? `${accountName}的钉钉账号记忆，所有私聊与群聊通用` : '钉钉账号记忆，所有私聊与群聊通用'}>
          <span className="m-avatar">{avatarChar}</span>
          <span className="m-acct-name">账号记忆</span>
          <span className="m-acct-sub">钉钉</span>
        </div>

        <div className="m-nav-group">
          <button className={'m-nav-item' + (view === 'soul' ? ' active' : '')} type="button" data-testid="nav-soul" title="SOUL.md"
            onClick={() => { setCreatedTopic(undefined); setView('soul') }}>
            <NavIcon kind="soul" />
            <span className="m-nav-label-txt">灵魂</span>
          </button>
          <button className={'m-nav-item' + (view === 'memory' ? ' active' : '')} type="button" data-testid="nav-memory" title="MEMORY.md"
            onClick={() => { setCreatedTopic(undefined); setView('memory') }}>
            <NavIcon kind="memory" />
            <span className="m-nav-label-txt">长期记忆</span>
            <span className="m-nav-count tnum" data-testid="nav-memory-count">{data?.entries.length ?? 0}</span>
          </button>
        </div>

        <div className="m-nav-sep" />

        <div className="m-sec-head">
          <button className="m-sec-toggle" type="button" aria-expanded={notesOpen} onClick={() => setNotesOpen(v => !v)}>
            <span>{notesOpen ? '▾' : '▸'}</span>
            <span>详细笔记</span>
          </button>
          <button className="m-icon-sm" type="button" data-testid="btn-new-note" title="新建详细笔记" aria-label="新建详细笔记"
            onClick={() => setModal('new-note')}>
            <NavIcon kind="plus" />
          </button>
        </div>

        {notesOpen && <div className="m-nav-group">
          {(data?.topics ?? []).map(item => <button key={item.file} type="button"
            className={'m-nav-item note' + (view === `topic:${item.file}` ? ' active' : '')}
            data-testid={`nav-note-${item.file}`} title={`memory/${item.file}`}
            onClick={() => { setCreatedTopic(undefined); setView(`topic:${item.file}`) }}>
            <NavIcon kind="note" />
            <span className="m-nav-label-txt mono">{item.file}</span>
          </button>)}
        </div>}

        <div className="m-sidebar-spacer" />

        <button className="m-history-btn" type="button" data-testid="btn-open-history" onClick={() => setModal('history')}>
          <NavIcon kind="clock" />
          <span>历史版本</span>
        </button>
      </aside>

      <main className="m-canvas" aria-live="polite">
        {accountPoll.error && <p role="alert" style={{ color: 'var(--m-danger)' }}>无法读取账号记忆，请检查服务连接。</p>}
        {!data && !accountPoll.error && <div className="mem-empty">读取中…</div>}
        {data && view === 'soul' && <SoulView account={data} busy={mutate.busy} onSave={saveSoul} onConfirmProposal={confirmProposal} />}
        {data && view === 'memory' && <EntriesView account={data} busy={mutate.busy} flashId={flashId}
          onAdd={addEntry} onEdit={editEntry} onForget={forgetEntry} onOrganize={organize}
          onOpenTopic={file => { setNotesOpen(true); setView(`topic:${file}`) }} />}
        {data && activeTopic && topicPoll.data && <TopicView file={activeTopic} content={topicPoll.data.content}
          entries={data.entries} busy={mutate.busy} initialEditing={createdTopic === activeTopic}
          onSave={saveTopic} onDelete={deleteTopic}
          onJumpEntry={id => { setFlashId(id); setView('memory') }} />}
      </main>

      {modal === 'history' && <HistoryModal data={historyPoll.data} busy={mutate.busy}
        onClose={() => setModal(undefined)} onRestore={restoreSnapshot} />}
      {modal === 'new-note' && <NewTopicModal existing={(data?.topics ?? []).map(item => item.file)} busy={mutate.busy}
        onClose={() => setModal(undefined)} onCreate={createTopic} />}
    </div>
  </div></div>
}
