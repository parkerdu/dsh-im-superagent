import type { DatabaseSync } from 'node:sqlite'
import type { AvatarDirectory, ChannelAdapter } from './adapter.ts'
import type { Account } from './types.ts'

const servicePattern = /账号安全|安全提醒|管理助手|直播助手|直播间|工作通知|考勤|审批|系统通知|服务直通车|钉钉小蜜|客服|项目助手|话题圈|机器人|(?:\b|_)bot(?:\b|$)/i

export function initAvatarTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS im_avatar_person (
      profile TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, url TEXT NOT NULL,
      updatedAt INTEGER NOT NULL, PRIMARY KEY(profile, kind, key)
    );
    CREATE TABLE IF NOT EXISTS im_avatar_group (
      profile TEXT NOT NULL, conversation TEXT NOT NULL, urls TEXT NOT NULL,
      updatedAt INTEGER NOT NULL, PRIMARY KEY(profile, conversation)
    );
    CREATE TABLE IF NOT EXISTS im_avatar_sync (
      profile TEXT PRIMARY KEY, syncedAt INTEGER NOT NULL
    );
  `)
}

export function avatarSyncedAt(db: DatabaseSync, profile: string): number {
  const row = db.prepare('SELECT syncedAt FROM im_avatar_sync WHERE profile = ?').get(profile) as { syncedAt: number } | undefined
  return row?.syncedAt ?? 0
}

export function saveAvatarDirectory(db: DatabaseSync, profile: string, directory: AvatarDirectory, now: number) {
  db.prepare('DELETE FROM im_avatar_person WHERE profile = ?').run(profile)
  db.prepare('DELETE FROM im_avatar_group WHERE profile = ?').run(profile)
  const putPerson = db.prepare('INSERT OR REPLACE INTO im_avatar_person(profile,kind,key,url,updatedAt) VALUES(?,?,?,?,?)')
  for (const [kind, map] of [['open', directory.people.open], ['user', directory.people.user], ['nick', directory.people.nick]] as const) {
    for (const [key, url] of Object.entries(map)) {
      if (key && url) putPerson.run(profile, kind, key, url, now)
    }
  }
  const putGroup = db.prepare('INSERT OR REPLACE INTO im_avatar_group(profile,conversation,urls,updatedAt) VALUES(?,?,?,?)')
  for (const [conversation, urls] of Object.entries(directory.groups)) {
    if (conversation && urls.length) putGroup.run(profile, conversation, JSON.stringify(urls.slice(0, 4)), now)
  }
  db.prepare('INSERT OR REPLACE INTO im_avatar_sync(profile,syncedAt) VALUES(?,?)').run(profile, now)
}

function lookupPersonUrl(db: DatabaseSync, profile: string, keys: { open?: string; user?: string; nick?: string }): string | undefined {
  const stmt = db.prepare('SELECT url FROM im_avatar_person WHERE profile = ? AND kind = ? AND key = ?')
  if (keys.open) {
    const row = stmt.get(profile, 'open', keys.open) as { url: string } | undefined
    if (row?.url) return row.url
  }
  if (keys.user) {
    const row = stmt.get(profile, 'user', keys.user) as { url: string } | undefined
    if (row?.url) return row.url
  }
  const nick = keys.nick?.trim()
  if (nick && !servicePattern.test(nick)) {
    const row = stmt.get(profile, 'nick', nick) as { url: string } | undefined
    if (row?.url) return row.url
  }
  return undefined
}

export function resolvePersonAvatar(
  db: DatabaseSync,
  adapter: ChannelAdapter | undefined,
  profile: string,
  keys: { open?: string; user?: string; nick?: string },
): string | undefined {
  if (!adapter?.avatars) return undefined
  const url = lookupPersonUrl(db, profile, keys)
  return url ? adapter.avatars.register(profile, url) : undefined
}

export function resolveGroupAvatars(
  db: DatabaseSync,
  adapter: ChannelAdapter | undefined,
  profile: string,
  conversation: string,
): string[] | undefined {
  if (!adapter?.avatars) return undefined
  const row = db.prepare('SELECT urls FROM im_avatar_group WHERE profile = ? AND conversation = ?').get(profile, conversation) as { urls: string } | undefined
  if (!row?.urls) return undefined
  try {
    const parsed = JSON.parse(row.urls) as unknown
    if (!Array.isArray(parsed)) return undefined
    const paths = [...new Set(parsed.flatMap(value => {
      const mapped = typeof value === 'string' ? adapter.avatars!.register(profile, value) : undefined
      return mapped ? [mapped] : []
    }))].slice(0, 4)
    return paths.length ? paths : undefined
  } catch { return undefined }
}

export function hydrateAccountAvatar(
  db: DatabaseSync,
  adapter: ChannelAdapter | undefined,
  account: Account,
  selfOpen?: string,
): Account {
  if (!adapter?.avatars) return account
  if (account.avatarUrl && adapter.avatars.has(account.profile, account.avatarUrl)) return account
  const avatarUrl = resolvePersonAvatar(db, adapter, account.profile, {
    open: selfOpen,
    user: account.userId,
    nick: account.name,
  })
  return avatarUrl ? { ...account, avatarUrl } : account
}
