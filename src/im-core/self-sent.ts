import type { ArchiveStore, DraftRow } from './archive-store.ts'
import type { ChatMessage } from './types.ts'

/** Called only after a manual delivery receipt or a live/sync event with verified sender provenance. */
export function learnSelfSent(store: ArchiveStore, profile: string, message: ChatMessage, reviewStates: string) {
  if (!message.text.trim() || message.aiSent || message.readState === 'failed' || message.readState === 'sending') return
  if (store.one(`SELECT 1 FROM dt_job WHERE profile=? AND kind='self_sent' AND
    json_extract(input,'$.sentId')=?`, profile, message.id)) return
  // Draft completion uses the host clock. Compare only DingTalk timestamps for unquoted replies.
  const row = store.one<DraftRow>(`SELECT d.value FROM dt_draft d
    JOIN dt_message m ON m.profile=d.profile AND m.conversation=d.conversation AND m.id=json_extract(d.value,'$.replyTo')
    WHERE d.profile=? AND d.conversation=? AND ${message.replyTo ? 'm.id=?' : 'm.at<=?'}
    AND d.state IN (${reviewStates}${message.replyTo ? ",'generating','regenerating','generation_failed','deferred','dismissed'" : ''})
    ORDER BY m.at DESC,m.seq DESC LIMIT 1`,
  profile, message.conversation, message.replyTo || message.at)
  const draft = row && store.draftValue(row)
  const source = draft && store.message(profile, draft.replyTo)
  if (source && message.threadId && source.threadId !== message.threadId) return
  const peer = store.conversation(profile, message.conversation)
  const jobId = store.enqueue('self_sent', profile, source ?? message, peer, draft?.revision ?? 0, {
    originalDraft: draft?.originalText ?? '', editedText: message.text, sentId: message.id,
  }, draft?.id)
  if (draft) store.put({ ...draft, state: 'replied_externally', revision: draft.revision + 1, jobId })
}
