import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { AvatarProxy, avatarPrefix, decodeAvatarMediaId, resolveAvatarUrl } from '../../src/channels/dingtalk/avatar.ts'
import { fetchAvatarDirectory } from '../../src/channels/dingtalk/avatar-sync.ts'
import { account, dm, fixture, group } from '../fixtures/dingtalk.ts'

function encodeUint(value: number | bigint): Buffer {
  if (typeof value === 'bigint') {
    const out = Buffer.alloc(9)
    out[0] = 0xcf
    out.writeBigUInt64BE(value, 1)
    return out
  }
  if (value <= 0x7f) return Buffer.from([value])
  if (value <= 0xff) return Buffer.from([0xcc, value])
  if (value <= 0xffff) {
    const out = Buffer.alloc(3)
    out[0] = 0xcd
    out.writeUInt16BE(value, 1)
    return out
  }
  const out = Buffer.alloc(5)
  out[0] = 0xce
  out.writeUInt32BE(value, 1)
  return out
}

function encodeSyntheticMediaId(mediaType: number, id: number | bigint, height: number, width: number, tag?: string): string {
  const count = tag === undefined ? 4 : 5
  const parts: Buffer[] = [
    Buffer.from([0x90 | count]),
    encodeUint(mediaType),
    encodeUint(id),
    encodeUint(height),
    encodeUint(width),
  ]
  if (tag !== undefined) {
    const strBuf = Buffer.from(tag, 'utf8')
    parts.push(Buffer.from([0xa0 | strBuf.length]), strBuf)
  }
  return '@' + Buffer.concat(parts).toString('base64url')
}

const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffd9', 'hex')])
const cacheFile = (dir: string, profile: string, url: string) =>
  join(dir, `${createHash('sha256').update(profile).update('\0').update(url).digest('hex')}.img`)

it('decodes synthetic MessagePack mediaIds across jpg, gif, png, webp with exact width_height order and rejects malformed inputs', () => {
  const jpgId = encodeSyntheticMediaId(0, 1234567890123n, 618, 638, 'synthetic-tag1')
  expect(decodeAvatarMediaId(jpgId)).toEqual({
    ext: 'jpg',
    width: 638,
    height: 618,
    canonicalUrl: `https://static.dingtalk.com/media/${jpgId.slice(1)}_638_618.jpg`,
    url: `https://static.dingtalk.com/media/${jpgId.slice(1)}_638_618.jpg_160x160.jpg`,
  })

  const gifId = encodeSyntheticMediaId(1, 9876543210123n, 393, 400, 'synthetic-gif01')
  expect(decodeAvatarMediaId(gifId)).toMatchObject({
    ext: 'gif',
    width: 400,
    height: 393,
    canonicalUrl: `https://static.dingtalk.com/media/${gifId.slice(1)}_400_393.gif`,
  })

  const pngId = encodeSyntheticMediaId(2, 424242, 800, 800)
  expect(decodeAvatarMediaId(pngId)).toMatchObject({
    ext: 'png',
    width: 800,
    height: 800,
    canonicalUrl: `https://static.dingtalk.com/media/${pngId.slice(1)}_800_800.png`,
  })

  const webpId = encodeSyntheticMediaId(4, 555555555n, 480, 640)
  expect(decodeAvatarMediaId(webpId)).toMatchObject({
    ext: 'webp',
    width: 640,
    height: 480,
    canonicalUrl: `https://static.dingtalk.com/media/${webpId.slice(1)}_640_480.webp`,
  })

  expect(resolveAvatarUrl(pngId)).toBe(`https://static.dingtalk.com/media/${pngId.slice(1)}_800_800.png_160x160.jpg`)
  expect(resolveAvatarUrl('https://static.dingtalk.com/media/direct.png')).toBe('https://static.dingtalk.com/media/direct.png')

  // Rejects unknown types, invalid dimensions, non-array payloads, trailing bytes, $ ids, and path traversal
  const badType = encodeSyntheticMediaId(3, 12345, 200, 200)
  const zeroDim = encodeSyntheticMediaId(0, 12345, 0, 200)
  const hugeDim = encodeSyntheticMediaId(0, 12345, 20001, 200)
  const trailing = '@' + Buffer.concat([Buffer.from(pngId.slice(1), 'base64url'), Buffer.from([0x01])]).toString('base64url')
  const shortArray = '@' + Buffer.from([0x93, 0x00, 0x01, 0x64]).toString('base64url')
  const mapPayload = '@' + Buffer.from([0x81, 0x01, 0x02, 0x00, 0x00, 0x00]).toString('base64url')
  for (const invalid of [
    '', 'plain', '$iwELsynthetic', '@short', '@../../etc/passwd', '@bad+slash/char',
    badType, zeroDim, hugeDim, trailing, shortArray, mapPayload,
  ]) {
    expect(decodeAvatarMediaId(invalid), invalid).toBeUndefined()
    expect(resolveAvatarUrl(invalid), invalid).toBe('')
  }
})

it('supports 2MB ceiling, octet-stream magic-byte verification, and profile-isolated disk LRU caching in AvatarProxy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-avatar-cache-'))
  const signal = new AbortController().signal
  try {
    const publicAddr = { address: '8.8.8.8', family: 4 }
    const largeJpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.alloc(600 * 1024), Buffer.from('ffd9', 'hex')])
    const urlLarge = 'https://static.dingtalk.com/media/large_avatar.jpg'
    const urlTooBigHeader = 'https://static.dingtalk.com/media/toobig_header.jpg'
    const urlTooBigStream = 'https://static.dingtalk.com/media/toobig_stream.jpg'
    const urlOctet = 'https://static.dingtalk.com/media/octet_avatar.jpg'
    const urlHostile = 'https://static.dingtalk.com/media/hostile_octet.jpg'
    const io = {
      resolve: vi.fn(async () => [publicAddr]),
      request: vi.fn(async (target: URL) => {
        if (target.href === urlLarge) {
          return { statusCode: 200, headers: { 'content-type': 'image/jpeg' }, body: Readable.from([largeJpeg]), close: vi.fn() }
        }
        if (target.href === urlTooBigHeader) {
          return { statusCode: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(2 * 1024 * 1024 + 1) }, body: Readable.from([jpeg]), close: vi.fn() }
        }
        if (target.href === urlTooBigStream) {
          const oversized = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.alloc(2 * 1024 * 1024), Buffer.from('ffd9', 'hex')])
          return { statusCode: 200, headers: { 'content-type': 'image/jpeg' }, body: Readable.from([oversized]), close: vi.fn() }
        }
        if (target.href === urlOctet) {
          return { statusCode: 200, headers: { 'content-type': 'application/octet-stream' }, body: Readable.from([jpeg]), close: vi.fn() }
        }
        return { statusCode: 200, headers: { 'content-type': 'application/octet-stream' }, body: Readable.from([Buffer.from('<svg/>')]), close: vi.fn() }
      }),
    }
    const first = new AvatarProxy(signal, io, () => 10_000, { maxImage: 2 * 1024 * 1024, cacheDir: dir })
    const largeKey = first.register('p1', urlLarge)!.slice(avatarPrefix.length)
    const bigHeaderKey = first.register('p1', urlTooBigHeader)!.slice(avatarPrefix.length)
    const bigStreamKey = first.register('p1', urlTooBigStream)!.slice(avatarPrefix.length)
    const octetKey = first.register('p1', urlOctet)!.slice(avatarPrefix.length)
    const hostileKey = first.register('p1', urlHostile)!.slice(avatarPrefix.length)

    expect(await first.read('p1', largeKey, signal)).toEqual({ type: 'image/jpeg', body: largeJpeg })
    expect(await first.read('p1', bigHeaderKey, signal)).toBeUndefined()
    expect(await first.read('p1', bigStreamKey, signal)).toBeUndefined()
    expect(await first.read('p1', octetKey, signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    expect(await first.read('p1', hostileKey, signal)).toBeUndefined()
    expect(io.request).toHaveBeenCalledTimes(5)

    // Second proxy instance serves p1 from disk without network, while p2 cannot reuse p1's disk cache
    const secondIo = { resolve: vi.fn(async () => [publicAddr]), request: vi.fn(async () => { throw new Error('unexpected network') }) }
    const second = new AvatarProxy(signal, secondIo, () => 20_000, { maxImage: 2 * 1024 * 1024, cacheDir: dir })
    const cachedKey = second.register('p1', urlOctet)!.slice(avatarPrefix.length)
    expect(await second.read('p1', cachedKey, signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    expect(secondIo.resolve).not.toHaveBeenCalled()

    const otherKey = second.register('p2', urlOctet)!.slice(avatarPrefix.length)
    expect(await second.read('p2', otherKey, signal)).toBeUndefined()
    expect(secondIo.resolve).toHaveBeenCalledOnce()

    // Tamper with the actual SHA-256 disk cache file for p1/urlOctet; fresh proxy rejects & unlinks it
    const targetCacheFile = cacheFile(dir, 'p1', urlOctet)
    expect(existsSync(targetCacheFile)).toBe(true)
    writeFileSync(targetCacheFile, 'image/jpeg\n<html>tampered</html>')
    const offlineIo = { resolve: vi.fn(async () => [publicAddr]), request: vi.fn(async () => { throw new Error('offline') }) }
    const afterTamper = new AvatarProxy(signal, offlineIo, () => 25_000, { maxImage: 2 * 1024 * 1024, cacheDir: dir })
    const tamperedKey = afterTamper.register('p1', urlOctet)!.slice(avatarPrefix.length)
    expect(await afterTamper.read('p1', tamperedKey, signal)).toBeUndefined()
    expect(offlineIo.request).toHaveBeenCalledOnce()
    expect(existsSync(targetCacheFile)).toBe(false)

    // Disk cache eviction is true LRU (readDisk refreshes mtime via utimesSync) rather than FIFO
    const lruDir = mkdtempSync(join(tmpdir(), 'im-avatar-lru-'))
    try {
      let now = 100_000
      const lruIo = {
        resolve: vi.fn(async () => [publicAddr]),
        request: vi.fn(async () => ({ statusCode: 200, headers: { 'content-type': 'image/jpeg' }, body: Readable.from([jpeg]), close: vi.fn() })),
      }
      const urlA = 'https://static.dingtalk.com/media/lru_a.jpg'
      const urlB = 'https://static.dingtalk.com/media/lru_b.jpg'
      const urlC = 'https://static.dingtalk.com/media/lru_c.jpg'
      const writer = new AvatarProxy(signal, lruIo, () => now, { cacheDir: lruDir, maxDiskEntries: 2 })
      expect(await writer.read('p1', writer.register('p1', urlA)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
      now += 10_000
      expect(await writer.read('p1', writer.register('p1', urlB)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
      // Touch A from disk via a fresh proxy at t+20s so B becomes least recently used
      now += 10_000
      const reader = new AvatarProxy(signal, lruIo, () => now, { cacheDir: lruDir, maxDiskEntries: 2 })
      expect(await reader.read('p1', reader.register('p1', urlA)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
      expect(lruIo.request).toHaveBeenCalledTimes(2)
      // Writing C at t+30s must evict B (LRU) while keeping A and C on disk
      now += 10_000
      expect(await writer.read('p1', writer.register('p1', urlC)!.slice(avatarPrefix.length), signal)).toEqual({ type: 'image/jpeg', body: jpeg })
      expect(existsSync(cacheFile(lruDir, 'p1', urlA))).toBe(true)
      expect(existsSync(cacheFile(lruDir, 'p1', urlB))).toBe(false)
      expect(existsSync(cacheFile(lruDir, 'p1', urlC))).toBe(true)
    } finally {
      rmSync(lruDir, { recursive: true, force: true })
    }

    // allowBenchFakeIp permits 198.18.0.0/15 TUN FakeIP while still strictly blocking loopback/LAN/metadata IPs
    const fakeIpIo = {
      resolve: vi.fn(async () => [{ address: '198.18.0.149', family: 4 }]),
      request: vi.fn(async () => ({ statusCode: 200, headers: { 'content-type': 'image/jpeg' }, body: Readable.from([jpeg]), close: vi.fn() })),
    }
    const tunProxy = new AvatarProxy(signal, fakeIpIo, () => 30_000, { allowBenchFakeIp: true })
    const tunKey = tunProxy.register('p1', urlOctet)!.slice(avatarPrefix.length)
    expect(await tunProxy.read('p1', tunKey, signal)).toEqual({ type: 'image/jpeg', body: jpeg })
    for (const blocked of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1']) {
      fakeIpIo.resolve.mockResolvedValueOnce([{ address: blocked, family: 4 }])
      const k = tunProxy.register('p1', `https://static.dingtalk.com/media/blocked_${blocked}.jpg`)!.slice(avatarPrefix.length)
      expect(await tunProxy.read('p1', k, signal)).toBeUndefined()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('discovers member avatars from groups, filters ambiguous nicks, hydrates account/conversations/messages, and isolates sync failures', async () => {
  const selfMedia = encodeSyntheticMediaId(2, 1001n, 800, 800, 'tag-self-00001')
  const peerMedia = encodeSyntheticMediaId(0, 1002n, 640, 640, 'tag-peer-00002')
  const extraMedia = encodeSyntheticMediaId(0, 1003n, 400, 500, 'tag-extra-0003')
  const dupMediaA = encodeSyntheticMediaId(2, 1004n, 300, 300, 'tag-dupA-00004')
  const dupMediaB = encodeSyntheticMediaId(2, 1005n, 300, 300, 'tag-dupB-00005')

  const query = vi.fn(async (args: string[]) => {
    if (args.includes('list-all')) {
      return { result: { groups: [{ openConversationId: group.id }, { openConversationId: 'broken-group' }], hasMore: false } }
    }
    if (args.includes('broken-group')) throw new Error('transient group failure')
    return {
      result: {
        list: [
          { openDingtalkId: account.selfOpenDingTalkId, userId: account.userId, memberNick: account.name, memberAvatarMediaId: selfMedia },
          { openDingtalkId: dm.peerId, userId: 'u-peer', memberNick: dm.title, memberAvatarMediaId: peerMedia },
          { openDingtalkId: 'O-extra', userId: 'u-extra', memberNick: 'Colleague', memberAvatarMediaId: extraMedia },
          { openDingtalkId: 'O-dup1', userId: 'u-dup1', memberNick: 'SameName', memberAvatarMediaId: dupMediaA },
          { openDingtalkId: 'O-dup2', userId: 'u-dup2', memberNick: 'SameName', memberAvatarMediaId: dupMediaB },
        ],
      },
    }
  })

  const dir = await fetchAvatarDirectory(query, account, new AbortController().signal, [group.id])
  expect(dir.people.open[account.selfOpenDingTalkId!]).toContain(selfMedia.slice(1))
  expect(dir.people.open[dm.peerId!]).toContain(peerMedia.slice(1))
  expect(dir.people.nick[dm.title]).toContain(peerMedia.slice(1))
  expect(dir.people.nick['SameName']).toBeUndefined()
  expect(dir.groups[group.id]).toHaveLength(4)
  expect(dir.groups[group.id]).not.toContain(resolveAvatarUrl(selfMedia))

  const avatars = new AvatarProxy(new AbortController().signal)
  const f = await fixture(undefined, mock => {
    Object.assign(mock, {
      avatars,
      avatarDirectory: vi.fn(async () => dir),
    })
  })
  try {
    f.ingest('direct')
    f.ingest('group', { target: group })
    await f.service.idle()

    expect(f.service.status().historyIncomplete).toBe(false)
    expect(f.service.status().account?.avatarUrl).toMatch(/^\/orchestrator\/api\/dingtalk\/avatar\/[A-Za-z0-9_-]{32}$/)

    const convs = f.service.conversations().items
    const dmConv = convs.find(c => c.id === dm.id)
    const groupConv = convs.find(c => c.id === group.id)
    expect(dmConv?.avatarUrl).toMatch(/^\/orchestrator\/api\/dingtalk\/avatar\/[A-Za-z0-9_-]{32}$/)
    expect(groupConv?.memberAvatars).toHaveLength(4)

    const dmPage = f.service.messages(dm.id, account.profile)
    expect(dmPage.messages[0]?.senderAvatarUrl).toBe(dmConv?.avatarUrl)
    const groupPage = f.service.messages(group.id, account.profile)
    expect(groupPage.messages[0]?.senderAvatarUrl).toMatch(/^\/orchestrator\/api\/dingtalk\/avatar\/[A-Za-z0-9_-]{32}$/)
  } finally {
    await f.close()
  }

  // A failing avatarDirectory never degrades historyIncomplete
  const failing = await fixture(undefined, mock => {
    Object.assign(mock, {
      avatars: new AvatarProxy(new AbortController().signal),
      avatarDirectory: vi.fn(async () => { throw new Error('dws unavailable') }),
    })
  })
  try {
    await failing.service.idle()
    expect(failing.service.status().historyIncomplete).toBe(false)
  } finally {
    await failing.close()
  }
})
