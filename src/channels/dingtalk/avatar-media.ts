const mediaIdPattern = /^@[A-Za-z0-9_-]{8,256}$/
const maxDimension = 20_000
const extensions: Record<number, 'jpg' | 'gif' | 'png' | 'webp'> = {
  0: 'jpg',
  1: 'gif',
  2: 'png',
  4: 'webp',
}

export interface DecodedAvatarMedia {
  readonly ext: 'jpg' | 'gif' | 'png' | 'webp'
  readonly width: number
  readonly height: number
  readonly canonicalUrl: string
  readonly url: string
}

type MsgValue = number | bigint | string | Uint8Array | boolean | null | MsgValue[]

function decodeMsgpack(bytes: Buffer): MsgValue | undefined {
  let offset = 0
  const need = (count: number) => offset + count <= bytes.length
  const read = (depth: number): MsgValue | undefined => {
    if (depth > 4 || !need(1)) return undefined
    const tag = bytes[offset++]!
    if (tag <= 0x7f) return tag
    if (tag >= 0xe0) return tag - 256
    if ((tag & 0xf0) === 0x90) return readArray(tag & 0x0f, depth + 1)
    if ((tag & 0xe0) === 0xa0) return readString(tag & 0x1f)
    switch (tag) {
      case 0xc0: return null
      case 0xc2: return false
      case 0xc3: return true
      case 0xc4: return need(1) ? readBin(bytes[offset++]!) : undefined
      case 0xc5: {
        if (!need(2)) return undefined
        const length = bytes.readUInt16BE(offset)
        offset += 2
        return readBin(length)
      }
      case 0xcc: return need(1) ? bytes[offset++]! : undefined
      case 0xcd: {
        if (!need(2)) return undefined
        const value = bytes.readUInt16BE(offset)
        offset += 2
        return value
      }
      case 0xce: {
        if (!need(4)) return undefined
        const value = bytes.readUInt32BE(offset)
        offset += 4
        return value
      }
      case 0xcf: {
        if (!need(8)) return undefined
        const value = bytes.readBigUInt64BE(offset)
        offset += 8
        return value
      }
      case 0xd0: return need(1) ? bytes.readInt8(offset++) : undefined
      case 0xd1: {
        if (!need(2)) return undefined
        const value = bytes.readInt16BE(offset)
        offset += 2
        return value
      }
      case 0xd2: {
        if (!need(4)) return undefined
        const value = bytes.readInt32BE(offset)
        offset += 4
        return value
      }
      case 0xd3: {
        if (!need(8)) return undefined
        const value = bytes.readBigInt64BE(offset)
        offset += 8
        return value
      }
      case 0xd9: return need(1) ? readString(bytes[offset++]!) : undefined
      case 0xda: {
        if (!need(2)) return undefined
        const length = bytes.readUInt16BE(offset)
        offset += 2
        return readString(length)
      }
      case 0xdc: {
        if (!need(2)) return undefined
        const length = bytes.readUInt16BE(offset)
        offset += 2
        return readArray(length, depth + 1)
      }
      default: return undefined
    }
  }
  const readBin = (length: number) => {
    if (!need(length)) return undefined
    const slice = bytes.subarray(offset, offset + length)
    offset += length
    return slice
  }
  const readString = (length: number) => {
    const slice = readBin(length)
    return slice ? slice.toString('utf8') : undefined
  }
  const readArray = (length: number, depth: number): MsgValue[] | undefined => {
    if (length > 16) return undefined
    const values: MsgValue[] = []
    for (let index = 0; index < length; index++) {
      const value = read(depth)
      if (value === undefined) return undefined
      values.push(value)
    }
    return values
  }
  const value = read(0)
  return value !== undefined && offset === bytes.length ? value : undefined
}

const dimension = (value: MsgValue): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= maxDimension ? value : undefined

/**
 * Decodes a DingTalk `@...` MessagePack mediaId into its validated static CDN URL.
 * DingTalk packs `[mediaType, id, height, width, ...]` and serves `<idWithoutAt>_<width>_<height>.<ext>`.
 */
export function decodeAvatarMediaId(mediaId: string): DecodedAvatarMedia | undefined {
  if (!mediaIdPattern.test(mediaId)) return undefined
  const idWithoutAt = mediaId.slice(1)
  if (idWithoutAt.length % 4 === 1) return undefined
  const bytes = Buffer.from(idWithoutAt, 'base64url')
  if (bytes.length < 6) return undefined
  const decoded = decodeMsgpack(bytes)
  if (!Array.isArray(decoded) || decoded.length < 4 || decoded.length > 8) return undefined
  const [mediaType, idValue, rawHeight, rawWidth] = decoded
  if (typeof mediaType !== 'number' || !(mediaType in extensions)) return undefined
  if ((typeof idValue !== 'number' || !Number.isSafeInteger(idValue) || idValue < 0) &&
    (typeof idValue !== 'bigint' || idValue < 0n)) return undefined
  const height = dimension(rawHeight!)
  const width = dimension(rawWidth!)
  if (!height || !width) return undefined
  const ext = extensions[mediaType]!
  const canonicalUrl = `https://static.dingtalk.com/media/${idWithoutAt}_${width}_${height}.${ext}`
  return { ext, width, height, canonicalUrl, url: `${canonicalUrl}_160x160.jpg` }
}

/** Resolves either an HTTPS avatar URL or a DingTalk `@...` avatar mediaId into a CDN URL. */
export function resolveAvatarUrl(value: unknown, options?: { canonical?: boolean }): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('https://')) return trimmed
  if (trimmed.startsWith('@')) {
    const decoded = decodeAvatarMediaId(trimmed)
    return decoded ? (options?.canonical ? decoded.canonicalUrl : decoded.url) : ''
  }
  return ''
}
