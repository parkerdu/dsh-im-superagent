import type { ArchiveStore, DraftRow } from './archive-store.ts'
import type { ChatMessage } from './types.ts'

/** Called only after a manual delivery receipt or a live/sync event with verified sender provenance. */
export function learnSelfSent(store: ArchiveStore, profile: string, message: ChatMessage, reviewStates: string) {
  if (!message.text.trim() || message.aiSent || message.readState === 'failed' || message.readState === 'sending') return
  if (store.one(`SELECT 1 FROM dt_job WHERE profile=? AND kind='self_sent' AND
    json_extract(input,'$.sentId')=?`, profile, message.id)) return
  const row = store.one<DraftRow>(`SELECT value FROM dt_draft WHERE profile=? AND conversation=? AND at<=?
    AND (? IS NULL OR json_extract(value,'$.replyTo')=?)
    AND state IN (${reviewStates}${message.replyTo ? ",'generating','regenerating','generation_failed','deferred','dismissed'" : ''})
    ORDER BY at DESC,rowid DESC LIMIT 1`,
  profile, message.conversation, message.at, message.replyTo ?? null, message.replyTo ?? null)
  const draft = row && store.draftValue(row)
  const source = draft && store.message(profile, draft.replyTo)
  if (source && (source.at > message.at || (message.threadId && source.threadId !== message.threadId))) return
  const peer = store.conversation(profile, message.conversation)
  const jobId = store.enqueue('self_sent', profile, source ?? message, peer, draft?.revision ?? 0, {
    originalDraft: draft?.originalText ?? '', editedText: message.text, sentId: message.id,
  }, draft?.id)
  if (draft) store.put({ ...draft, state: 'replied_externally', revision: draft.revision + 1, jobId })
}
