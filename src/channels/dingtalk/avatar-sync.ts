import type { AvatarDirectory } from '../../im-core/adapter.ts'
import type { Account } from '../../im-core/types.ts'
import { resolveAvatarUrl } from './avatar-media.ts'
import { exactId, list, record, str } from './mapper.ts'

type QueryFn = (args: string[], signal?: AbortSignal) => Promise<Record<string, unknown>>

const MAX_GROUP_PAGES = 3
const MAX_GROUPS = 40
const MAX_MEMBER_PAGES = 3
const CONCURRENCY = 3
const GROUP_TIMEOUT_MS = 12_000

/** Fetches group memberships with bounded concurrency and decodes real member avatar CDN URLs. */
export async function fetchAvatarDirectory(
  query: QueryFn,
  account: Account,
  signal: AbortSignal,
  preferredGroups: readonly string[] = [],
): Promise<AvatarDirectory> {
  const open: Record<string, string> = {}
  const user: Record<string, string> = {}
  const nickCandidates = new Map<string, string | null>()
  const groups: Record<string, string[]> = {}
  const groupIds = new Set<string>(preferredGroups.filter(Boolean))

  let cursor = ''
  const seenCursors = new Set<string>()
  for (let page = 0; page < MAX_GROUP_PAGES && !signal.aborted; page++) {
    try {
      const args = ['--profile', account.profile, 'chat', 'group', 'list-all', '--limit', '200',
        ...(cursor ? ['--cursor', cursor] : []), '-f', 'json']
      const result = await query(args, AbortSignal.any([signal, AbortSignal.timeout(GROUP_TIMEOUT_MS)]))
      const data = record(result.result ?? result)
      for (const value of list(data.groups ?? data.items ?? data.list)) {
        const row = record(value)
        const id = exactId(row.openConversationId ?? row.conversationId)
        if (id) groupIds.add(id)
      }
      const next = str(data.nextCursor, data.cursor)
      if (data.hasMore !== true || !next || seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    } catch { break }
  }

  const queue = [...groupIds].slice(0, MAX_GROUPS)
  const recordNick = (nick: string, url: string) => {
    const clean = nick.trim()
    if (!clean) return
    const existing = nickCandidates.get(clean)
    if (existing === undefined) nickCandidates.set(clean, url)
    else if (existing !== url) nickCandidates.set(clean, null)
  }

  const selfOpen = account.selfOpenDingTalkId
  const selfUser = account.userId

  await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length && !signal.aborted) {
      const conversationId = queue.shift()!
      const others: string[] = []
      const selfAvatars: string[] = []
      const seenUrls = new Set<string>()
      let memberCursor = ''
      const seenMemberCursors = new Set<string>()
      for (let page = 0; page < MAX_MEMBER_PAGES && !signal.aborted; page++) {
        try {
          const args = ['--profile', account.profile, 'chat', 'group', 'members', '--id', conversationId,
            ...(memberCursor ? ['--cursor', memberCursor] : []), '-f', 'json']
          const result = await query(args, AbortSignal.any([signal, AbortSignal.timeout(GROUP_TIMEOUT_MS)]))
          const data = record(result.result ?? result)
          for (const value of list(data.list ?? data.members ?? data.items)) {
            const row = record(value)
            const url = resolveAvatarUrl(str(row.memberAvatarMediaId, row.avatarMediaId, row.avatarUrl, row.avatar))
            if (!url) continue
            const openId = exactId(row.openDingtalkId ?? row.openDingTalkId)
            const userId = exactId(row.userId ?? row.memberUserId ?? row.memberDingtalkId)
            const nick = str(row.memberNick, row.nick, row.name)
            if (openId) open[openId] = url
            if (userId) user[userId] = url
            if (nick) recordNick(nick, url)
            if (!seenUrls.has(url)) {
              seenUrls.add(url)
              const isSelf = (!!selfOpen && openId === selfOpen) || (!!selfUser && userId === selfUser)
              if (isSelf) selfAvatars.push(url)
              else others.push(url)
            }
          }
          const next = str(data.nextCursor, data.cursor)
          if (data.hasMore !== true || !next || seenMemberCursors.has(next)) break
          seenMemberCursors.add(next)
          memberCursor = next
        } catch { break }
      }
      const collage = [...others, ...selfAvatars].slice(0, 4)
      if (collage.length) groups[conversationId] = collage
    }
  }))

  const nick: Record<string, string> = {}
  for (const [key, value] of nickCandidates) {
    if (value) nick[key] = value
  }
  return { people: { open, user, nick }, groups }
}
