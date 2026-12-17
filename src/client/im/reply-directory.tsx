import { useState } from 'react'
import type { Conversation, Draft } from '../../im-core/types.ts'
import { usePanel } from '../provider.tsx'
import { gateReason, reviewable } from './shared.tsx'

export function ReplyDirectory({ current, items, replies, jump, close }: {
  current?: string; items: Conversation[]; replies: Draft[]; jump: (conversation: Conversation, anchor: string) => void; close: () => void
}) {
  const { t } = usePanel()
  const [all, setAll] = useState(true)
  const groups: Draft[][] = [[], [], []]
  for (const draft of replies) {
    if (!all && draft.conversation !== current) continue
    const index = draft.state === 'ask_owner' ? 1 : reviewable(draft) || ['generation_failed','delivery_unknown','deferred','generating','regenerating','sending'].includes(draft.state) ? 0 : 2
    groups[index]!.push(draft)
  }
  return <>
    <header className="dt-right-head"><strong>回复目录</strong>
      <div className="dt-seg"><button className={!all ? 'active' : ''} onClick={() => setAll(false)}>当前会话</button>
        <button className={all ? 'active' : ''} onClick={() => setAll(true)}>全部会话</button></div>
      <button className="im-chip" onClick={close}>收起</button>
    </header>
    <div className="dt-right-body">{groups.map((group, i) => <section className="dt-dir-group" key={i}>
      <h4>{['待审与拦截', '求助主人', '已处理'][i]}<span>{group.length}</span></h4>
      {group.map(draft => {
        const item = items.find(c => c.id === draft.conversation)
        const blocked = draft.state === 'blocked_for_review'
        return <button key={draft.id} className={'dt-dir-item' + (blocked ? ' blocked' : '')} disabled={!item}
          onClick={() => item && jump(item, draft.replyTo)}>
          <span className="dt-dir-top">{item?.title ?? '会话不可用'}<span className={'dt-state-tag ' + (blocked ? 'blocked' : i === 2 ? 'done' : 'pending')}>
            {t(`ding.state.${draft.state}`)}</span></span>
          <span className="dt-dir-txt">{draft.submittedText ?? draft.text}</span>
          {blocked && <small>{draft.gateIssues?.map(gateReason).join(' · ')}</small>}
        </button>
      })}
    </section>)}</div>
  </>
}
