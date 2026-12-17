import { useState } from 'react'
import { usePoll } from '../api.ts'
import { useAction, usePanel } from '../provider.tsx'
import { MarkdownLite } from '../widgets.tsx'
import { time } from '../im/shared.tsx'

/** Keep extraction, projection diagnostics and retries available for the selected conversation. */
export function Activity({ profile, conversation }: { profile: string; conversation: string }) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET memory/overview', { query: { profile, conversation } }), [call, profile, conversation])
  const [file, set] = useState('people.md')
  const retry = useAction((id: string, projection: boolean) => projection
    ? call('POST memory/projections/:id/retry', { id, body: { profile, conversation } })
    : call('POST memory/jobs/:id/retry', { id, body: { profile } }), { reload })
  if (error) return <p role="alert">会话记忆暂时不可用</p>
  if (!data) return <p>{t('loading')}</p>
  const files = new Map([['people.md', data.peopleMd], ['MEMORY.md', data.memoryMd]])
  for (const note of data.notes) files.set(note.path, note.content)
  const content = files.get(file)
  return <section className="sa-card">
    <header className="sa-head"><strong>{t('ding.memoryActivity')} · v{data.version}</strong>
      <button className="im-chip" onClick={reload}>{t('ding.refreshMemory')}</button></header>
    {data.projections.map(issue => <div key={issue.id} className="dt-set-row">
      {issue.path.split('/').at(-1)} · {t(`ding.projection.${issue.error}`)}
      <button className="im-chip" disabled={retry.busy} onClick={() => retry.run(issue.id, true)}>{t('ding.retryProjection')}</button>
    </div>)}
    {data.jobs.map(job => <div key={job.id} className="dt-set-row">
      {t(`ding.job.${job.kind}`)} · {time(job.at, t, true)} · {t(`ding.jobState.${job.state}`)}
      {job.state === 'failed' && <button className="im-chip" disabled={retry.busy} onClick={() => retry.run(job.id, false)}>{t('ding.retryJob')}</button>}
    </div>)}
    {!data.jobs.length && <p className="im-muted">{t('ding.noJobs')}</p>}
    <details><summary>查看提取记录</summary>
      <select aria-label="提取记录" value={file} onChange={event => set(event.target.value)}>
        {[...files.keys()].map(path => <option key={path} value={path}>{path.split('/').at(-1)}</option>)}
      </select>
      {content ? <MarkdownLite text={content} /> : <p>{t('ding.noMemory')}</p>}
    </details>
  </section>
}
