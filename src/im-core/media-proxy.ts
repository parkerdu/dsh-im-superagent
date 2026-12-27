import { randomBytes } from 'node:crypto'

export const mediaPrefix = '/orchestrator/api/dingtalk/media/'
const keyPattern = /^[A-Za-z0-9_-]{32}$/
export const mediaIdPattern = /^[@$](?!.*\.\.)[A-Za-z0-9_+=/.-]{6,256}$/
export const maxMediaBytes = 2 * 1024 * 1024
const cacheLifetime = 10 * 60_000
const failureDelay = 20_000
const maxConcurrent = 3

export const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type ImageType = typeof imageTypes[number]
export type MediaImage = { type: ImageType; body: Buffer }
export interface MediaTarget {
  profile: string
  conversation: string
  messageId: string
  resourceId: string
}
export type MediaFetcher = (target: MediaTarget, signal: AbortSignal) => Promise<MediaImage | undefined>

interface MediaEntry {
  target: MediaTarget
  image?: MediaImage
  expires: number
  pending?: Promise<MediaImage | undefined>
  cancel?: AbortController
  consumers: number
}

/** Verify image magic bytes and structure so only validated raster bitmaps are served. */
export function detectBitmap(body: Buffer): ImageType | undefined {
  if (body.length < 12 || body.length > maxMediaBytes) return
  if (body.length >= 45 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
    body.toString('ascii', 12, 16) === 'IHDR' && body.toString('ascii', body.length - 8, body.length - 4) === 'IEND') {
    return 'image/png'
  }
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff && body.readUInt16BE(body.length - 2) === 0xffd9) {
    return 'image/jpeg'
  }
  if (body.length >= 15 && ['GIF87a', 'GIF89a'].includes(body.toString('ascii', 0, 6)) && body.at(-1) === 0x3b) {
    return 'image/gif'
  }
  if (body.length >= 20 && body.toString('ascii', 0, 4) === 'RIFF' && body.readUInt32LE(4) + 8 === body.length &&
    body.toString('ascii', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(body.toString('ascii', 12, 16))) {
    return 'image/webp'
  }
}

// Open IDs are opaque CLI arguments, never paths. Base64 may contain '/'.
export const cleanToken = (value: string) => /^[A-Za-z0-9_@$+][A-Za-z0-9_+=/@$.-]{0,255}$/.test(value) && !value.includes('..')
export function validMediaTarget(target: MediaTarget) {
  return !!target.profile && !/[\s,\\/]/.test(target.profile) && cleanToken(target.conversation) &&
    cleanToken(target.messageId) && mediaIdPattern.test(target.resourceId)
}

export function cleanMediaText(text: string) {
  if (!/download-media/i.test(text)) return text
  return text.replace(/[ \t]*注意\s*[:：]\s*如需下载\s*使用\s*`?dws\s+chat\s+message\s+download-media`?\s*命令下载[。.]?/gi, '')
}

export function imageMarkers(text: string) {
  return cleanMediaText(text).replace(/!?\[(?:图片消息|图片|image|img|photo|picture)\]\((?:mediaId=)?[@$][^)]+\)/gi, '[图片]')
}

/** Extracts DingTalk mediaIds and CDN image URLs referenced inside message text. */
export function extractMediaRefs(text: string): { mediaIds: string[]; urls: string[] } {
  const mediaIds = new Set<string>()
  const urls = new Set<string>()
  const patterns = [
    /!?\[(?:图片消息|图片|image|img|photo|picture)\]\((?:mediaId=)?([@$][A-Za-z0-9_+=/.-]{6,256})\)/gi,
    /!?\[(?:图片消息|图片|image|img|photo|picture)\]\((https:\/\/[^)\s]+)\)/gi,
  ]
  for (const match of text.matchAll(patterns[0]!)) {
    const id = match[1]!.trim()
    if (mediaIdPattern.test(id)) mediaIds.add(id)
  }
  for (const match of text.matchAll(patterns[1]!)) {
    urls.add(match[1]!.trim())
  }
  return { mediaIds: [...mediaIds].slice(0, 8), urls: [...urls].slice(0, 8) }
}

async function until<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort = () => {}
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })])
  } finally { signal.removeEventListener('abort', abort) }
}

/** Scoped opaque-key proxy for message image resources, bounded in concurrency, entries, and byte size. */
export class MediaProxy {
  private readonly entries = new Map<string, MediaEntry>()
  private active = 0
  private readonly waiting = new Set<() => void>()

  constructor(private readonly signal: AbortSignal, private readonly fetcher: MediaFetcher,
    private readonly now = Date.now, private readonly prefix = mediaPrefix) {}

  register(target: MediaTarget): string | undefined {
    if (!validMediaTarget(target)) return
    for (const [key, entry] of this.entries) {
      if (entry.target.profile === target.profile && entry.target.conversation === target.conversation &&
        entry.target.messageId === target.messageId && entry.target.resourceId === target.resourceId) {
        this.entries.delete(key)
        this.entries.set(key, entry)
        return this.prefix + key
      }
    }
    if (this.entries.size >= 512) this.entries.delete(this.entries.keys().next().value!)
    const key = randomBytes(24).toString('base64url')
    this.entries.set(key, { target, expires: 0, consumers: 0 })
    return this.prefix + key
  }

  async fetch(target: MediaTarget, signal: AbortSignal) {
    const path = this.register(target)
    if (path) return this.read(target.profile, path.slice(this.prefix.length), signal)
  }

  async read(profile: string, key: string, signal: AbortSignal): Promise<MediaImage | undefined> {
    if (!keyPattern.test(key) || signal.aborted || this.signal.aborted) return
    const entry = this.entries.get(key)
    if (!entry || entry.target.profile !== profile) return
    if (entry.expires > this.now()) return entry.image
    if (!entry.pending) {
      // Four browser loads can race a draft prefetch. Wait for a slot rather
      // than caching or displaying a false download failure under contention.
      if (this.active >= maxConcurrent) {
        if (this.waiting.size >= 24) return
        const next = Promise.withResolvers<void>()
        this.waiting.add(next.resolve)
        try {
          await until(next.promise, AbortSignal.any([signal, this.signal, AbortSignal.timeout(15_000)]))
        } catch {
          this.waiting.delete(next.resolve)
          this.wakeNext()
          return
        }
        // read reserves synchronously. A cached or shared result leaves this slot free.
        const result = this.read(profile, key, signal)
        this.wakeNext()
        return result
      }
      this.active++
      delete entry.image
      const cancel = entry.cancel = new AbortController()
      const timed = AbortSignal.any([this.signal, cancel.signal, AbortSignal.timeout(15_000)])
      entry.pending = this.fetcher(entry.target, timed)
        .then(image => (image && detectBitmap(image.body) === image.type ? image : undefined))
        .catch(() => undefined)
        .then(image => {
          if (cancel.signal.aborted || timed.aborted) return
          entry.expires = this.now() + (image ? cacheLifetime : failureDelay)
          entry.image = image
          if (image) this.trimImages()
          return image
        })
        .finally(() => {
          this.active--
          delete entry.pending
          delete entry.cancel
          this.wakeNext()
        })
    }
    entry.consumers++
    try { return await until(entry.pending, signal) }
    catch { return }
    finally {
      entry.consumers--
      if (!entry.consumers && signal.aborted) entry.cancel?.abort()
    }
  }

  private wakeNext() {
    if (this.active >= maxConcurrent) return
    const wake = this.waiting.values().next().value
    if (wake) { this.waiting.delete(wake); wake() }
  }

  private trimImages() {
    const images = [...this.entries.values()].filter(entry => entry.image)
    for (const entry of images.slice(0, Math.max(0, images.length - 36))) {
      delete entry.image
      entry.expires = 0
    }
  }
}
