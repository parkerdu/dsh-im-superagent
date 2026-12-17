import type { Account, ChatMessage } from '../../im-core/types.ts'
import type { Target } from '../../im-core/adapter.ts'
import { record } from './mapper.ts'

export function recoverPeer(rows: unknown[], messages: ChatMessage[], account: Account, target: Target, candidate: (id: string) => void) {
  const valid = rows.every(value => {
    const row = record(value)
    const ids = [row.openConversationId, row.conversationId, row.conversation_id, row.openconversation_id]
    return (row.openConversationId === target.id || row.conversationId === target.id) &&
      ids.every(id => id === undefined || id === target.id)
  })
  if (valid && messages.every(message => message.senderOpenDingTalkId)) {
    const peers = [...new Set(messages.map(message => message.senderOpenDingTalkId).filter(id => id !== account.selfOpenDingTalkId))]
    if (peers.length === 1) candidate(peers[0]!)
  }
}
