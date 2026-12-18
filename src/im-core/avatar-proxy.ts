import { createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { join } from 'node:path'
import type { IncomingHttpHeaders } from 'node:http'

const keyPattern = /^[A-Za-z0-9_-]{32}$/
const defaultMaxImage = 512 * 1024
const cacheLifetime = 5 * 60_000
const diskLifetime = 6 * 60 * 60_000
const maxDiskEntries = 256
const maxEntries = 2048
const maxMemoryImages = 128
const failureDelay = 30_000
const types = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
type ImageType = typeof types[number]
type Address = { address: string; family: number }
type Image = { type: ImageType; body: Buffer }
type Reply = { statusCode?: number; headers: IncomingHttpHeaders; body: AsyncIterable<Uint8Array>; close(): void }
export interface Transport {
  resolve(hostname: string): Promise<Address[]>
  request(url: URL, address: Address, signal: AbortSignal): Promise<Reply>
}
export interface AvatarProxyOptions {
  maxImage?: number
  cacheDir?: string
  maxDiskEntries?: number
  allowBenchFakeIp?: boolean
}
interface AvatarEntry {
  profile: string
  url: URL
  image?: Image
  expires: number
  pending?: Promise<Image | undefined>
  cancel?: AbortController
  consumers: number
}

const excluded = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) excluded.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  excluded.addSubnet(address, prefix, 'ipv6')
}
const benchFakeIp = new BlockList()
benchFakeIp.addSubnet('198.18.0.0', 15, 'ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function isPublic({ address, family }: Address, allowBenchFakeIp = false) {
  if (address.includes('%') || isIP(address) !== family) return false
  if (family === 4) {
    if (allowBenchFakeIp && benchFakeIp.check(address, 'ipv4')) return true
    return !excluded.check(address, 'ipv4')
  }
  return family === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6')
}

export function requestAvatar(url: URL, address: Address, signal: AbortSignal): Promise<Reply> {
  return new Promise((resolve, reject) => {
    // Keeping the original hostname preserves SNI, Host, and certificate verification.
    const outgoing = request(url, { agent: false, family: address.family, signal,
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
      headers: { Accept: types.join(', ') } }, response => resolve({
      statusCode: response.statusCode, headers: response.headers, body: response, close: () => response.destroy(),
    }))
    outgoing.on('error', reject)
    outgoing.end()
  })
}

const transport: Transport = {
  resolve: hostname => lookup(hostname, { all: true, verbatim: true }),
  request: requestAvatar,
}

function parseUrl(value: string, hosts: ReadonlySet<string>) {
  if (!/^https:\/\/[^/?#]+\//i.test(value) || value.length > 2048 || /[\s\\]/u.test(value)) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && hosts.has(url.hostname) && !url.username && !url.password && !url.port &&
      !url.hash && !url.search && url.pathname.startsWith('/media/') && !value.slice(8, value.indexOf('/', 8)).includes('@')) return url
  } catch { /* Unsupported source. */ }
}

function signature(type: ImageType, body: Buffer) {
  switch (type) {
    case 'image/png':
      return body.length >= 45 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
        body.toString('ascii', 12, 16) === 'IHDR' && body.toString('ascii', body.length - 8, body.length - 4) === 'IEND'
    case 'image/jpeg':
      return body.length >= 12 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff && body.readUInt16BE(body.length - 2) === 0xffd9
    case 'image/gif':
      return body.length >= 15 && ['GIF87a', 'GIF89a'].includes(body.toString('ascii', 0, 6)) && body.at(-1) === 0x3b
    case 'image/webp':
      return body.length >= 20 && body.toString('ascii', 0, 4) === 'RIFF' && body.readUInt32LE(4) + 8 === body.length &&
        body.toString('ascii', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(body.toString('ascii', 12, 16))
  }
}

function detectSignature(body: Buffer): ImageType | undefined {
  for (const type of types) {
    if (signature(type, body)) return type
  }
  return undefined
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

/** Registers scoped avatar references and serves validated public bitmaps from a bounded private cache. */
export class AvatarProxy {
  private readonly entries = new Map<string, AvatarEntry>()
  private readonly byUrl = new Map<string, string>()
  private readonly maxImage: number
  private readonly cacheDir?: string
  private readonly maxDiskEntries: number
  private readonly allowBenchFakeIp: boolean
  private active = 0

  constructor(private readonly signal: AbortSignal, private readonly io = transport, private readonly now = Date.now,
    private readonly hosts: ReadonlySet<string> = new Set(), private readonly prefix = '/orchestrator/api/im/avatar/',
    options?: AvatarProxyOptions) {
    this.maxImage = options?.maxImage ?? defaultMaxImage
    this.cacheDir = options?.cacheDir
    this.maxDiskEntries = options?.maxDiskEntries ?? maxDiskEntries
    this.allowBenchFakeIp = options?.allowBenchFakeIp === true
  }

  register(profile: string, value: string) {
    const url = parseUrl(value, this.hosts)
    if (!url) return
    const lookupKey = `${profile}\0${url.href}`
    const existing = this.byUrl.get(lookupKey)
    if (existing) {
      const entry = this.entries.get(existing)
      if (entry) {
        this.entries.delete(existing)
        this.entries.set(existing, entry)
        return this.prefix + existing
      }
      this.byUrl.delete(lookupKey)
    }
    if (this.entries.size >= maxEntries) {
      const oldestKey = this.entries.keys().next().value!
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.byUrl.delete(`${oldest.profile}\0${oldest.url.href}`)
    }
    const key = randomBytes(24).toString('base64url')
    this.entries.set(key, { profile, url, expires: 0, consumers: 0 })
    this.byUrl.set(lookupKey, key)
    return this.prefix + key
  }

  has(profile: string, path: string | undefined) {
    return !!path?.startsWith(this.prefix) && this.entries.get(path.slice(this.prefix.length))?.profile === profile
  }

  async read(profile: string, key: string, signal: AbortSignal) {
    if (!keyPattern.test(key) || signal.aborted || this.signal.aborted) return
    const entry = this.entries.get(key)
    if (!entry || entry.profile !== profile) return
    if (entry.expires > this.now()) return entry.image
    const disk = this.readDisk(profile, entry.url)
    if (disk) {
      entry.image = disk
      entry.expires = this.now() + cacheLifetime
      this.trimImages()
      return disk
    }
    if (!entry.pending) {
      if (this.active >= 4) return
      this.active++
      delete entry.image
      const cancel = entry.cancel = new AbortController()
      entry.pending = this.fetch(entry.url, AbortSignal.any([this.signal, cancel.signal, AbortSignal.timeout(5000)])).catch(() => undefined)
        .then(image => {
          if (cancel.signal.aborted) return
          entry.expires = this.now() + (image ? cacheLifetime : failureDelay)
          entry.image = image
          if (image) {
            this.writeDisk(profile, entry.url, image)
            this.trimImages()
          }
          return image
        }).finally(() => { this.active--; delete entry.pending; delete entry.cancel })
    }
    entry.consumers++
    try { return await until(entry.pending, signal) }
    catch { return }
    finally {
      entry.consumers--
      if (!entry.consumers && signal.aborted) entry.cancel?.abort()
    }
  }

  private diskPath(profile: string, url: URL) {
    if (!this.cacheDir) return undefined
    const digest = createHash('sha256').update(profile).update('\0').update(url.href).digest('hex')
    return join(this.cacheDir, `${digest}.img`)
  }

  private readDisk(profile: string, url: URL): Image | undefined {
    const file = this.diskPath(profile, url)
    if (!file) return undefined
    try {
      const info = statSync(file)
      if (!info.isFile() || info.size > this.maxImage + 64 || this.now() - info.mtimeMs > diskLifetime) {
        if (info.isFile()) try { unlinkSync(file) } catch { /* Best-effort cleanup. */ }
        return undefined
      }
      const raw = readFileSync(file)
      const sep = raw.indexOf(0x0a)
      const type = sep > 0 && sep <= 32 ? raw.subarray(0, sep).toString('ascii') as ImageType : undefined
      const body = type && types.includes(type) ? raw.subarray(sep + 1) : undefined
      if (!type || !body || body.length > this.maxImage || !signature(type, body)) {
        try { unlinkSync(file) } catch { /* Best-effort cleanup of corrupted cache entry. */ }
        return undefined
      }
      const stamp = new Date(this.now())
      try { utimesSync(file, stamp, stamp) } catch { /* Best-effort LRU timestamp refresh. */ }
      return { type, body }
    } catch { return undefined }
  }

  private writeDisk(profile: string, url: URL, image: Image) {
    const file = this.diskPath(profile, url)
    if (!file || !this.cacheDir) return
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 })
      const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
      writeFileSync(temp, Buffer.concat([Buffer.from(image.type + '\n', 'ascii'), image.body]), { mode: 0o600 })
      renameSync(temp, file)
      const stamp = new Date(this.now())
      try { utimesSync(file, stamp, stamp) } catch { /* Best-effort timestamp alignment. */ }
      const files = readdirSync(this.cacheDir).filter(name => name.endsWith('.img'))
      if (files.length > this.maxDiskEntries) {
        const aged = files.map(name => {
          const full = join(this.cacheDir!, name)
          try { return { full, mtime: statSync(full).mtimeMs } } catch { return { full, mtime: 0 } }
        }).sort((a, b) => a.mtime - b.mtime)
        for (const item of aged.slice(0, aged.length - this.maxDiskEntries)) {
          try { unlinkSync(item.full) } catch { /* Best-effort eviction. */ }
        }
      }
    } catch { /* Graceful fallback to memory-only caching. */ }
  }

  private trimImages() {
    const images = [...this.entries.values()].filter(entry => entry.image)
    for (const entry of images.slice(0, Math.max(0, images.length - maxMemoryImages))) {
      delete entry.image
      entry.expires = 0
    }
  }

  private async fetch(url: URL, signal: AbortSignal): Promise<Image | undefined> {
    const addresses = await until(this.io.resolve(url.hostname), signal)
    const address = addresses[0]
    if (!address || addresses.some(item => !isPublic(item, this.allowBenchFakeIp))) return
    const response = await this.io.request(url, address, signal)
    try {
      const rawType = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
      const explicitType = rawType && types.includes(rawType as ImageType) ? rawType as ImageType : undefined
      const octetStream = rawType === 'application/octet-stream'
      const length = response.headers['content-length']
      if (response.statusCode !== 200 || (!explicitType && !octetStream) ||
        (length !== undefined && (!/^\d+$/.test(length) || Number(length) > this.maxImage)) ||
        response.headers['content-encoding']) return
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of response.body) {
        signal.throwIfAborted()
        total += chunk.length
        if (total > this.maxImage) return
        chunks.push(Buffer.from(chunk))
      }
      const body = Buffer.concat(chunks)
      if (length !== undefined && total !== Number(length)) return
      const verified = explicitType ? (signature(explicitType, body) ? explicitType : undefined) : detectSignature(body)
      if (verified) return { type: verified, body }
    } finally { response.close() }
  }
}
