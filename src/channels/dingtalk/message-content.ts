import { cleanMediaText, extractMediaRefs, mediaIdPattern } from '../../im-core/media-proxy.ts'

type Row = Record<string, unknown>
const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const string = (v: unknown) => typeof v === 'string' ? v : ''
const marker = (id: string) => mediaIdPattern.test(id) ? `[图片消息](mediaId=${id})` : '[图片消息]'

// DWS streams project content to Markdown. Atomic history also includes text,
// resourceRefs and sometimes a structured or JSON-encoded rich text body.
export function messageContent(row: Row): string {
  let content = row.content
  if (typeof content === 'string' && /^[\s]*[\[{]/.test(content)) {
    try { content = JSON.parse(content) } catch { /* Plain Markdown. */ }
  }
  const body = object(content)
  const rich = body.richText ?? body.rich_text ?? row.richText ?? (Array.isArray(body.content) ? body.content : content)
  const picture = (part: Row) => {
    const id = string(part.mediaId ?? part.media_id ?? object(part.picture).mediaId ?? object(part.image).mediaId)
    if (/^(?:video|file|audio|voice)$/i.test(string(part.messageType ?? part.msgtype ?? part.type))) return ''
    // downloadCode is not a mediaId and the CLI cannot redeem it.
    return id || part.downloadCode || part.picture || /^(?:picture|image|pic)$/i.test(string(part.type)) ? marker(id) : ''
  }
  const richBody = Array.isArray(rich) && rich.some(v => object(v).text || picture(object(v)))
    ? rich.map(v => typeof v === 'string' ? v : string(object(v).text) + picture(object(v))).join('') : ''
  const text = string(body.text) || string(body.content) || string(row.text)
  const inline = picture(body) || picture(row)
  const insert = (text: string, image: string) => /\[图片(?:消息)?\](?!\()/.test(text)
    ? text.replace(/\[图片(?:消息)?\](?!\()/, () => image) : text + image
  let value = cleanMediaText(richBody || text || (!inline && string(row.content)) || '')
  if (inline && !value.includes(inline) && !extractMediaRefs(value).mediaIds.length) {
    value = insert(value, inline)
  }
  const ids = new Set(extractMediaRefs(value).mediaIds)
  if (Array.isArray(row.resourceRefs)) {
    for (const ref of row.resourceRefs.map(object)) {
      const id = string(ref.resourceId)
      if (ref.resourceIdType !== 'mediaId' || !mediaIdPattern.test(id) || ids.has(id) || ids.size >= 8) continue
      if (!/image|picture|rich|图片/i.test([row.messageType, ref.type, ref.contentType, value.includes('[图片') ? '图片' : ''].join(' '))) continue
      value = insert(value, marker(id))
      ids.add(id)
    }
  }
  return value
}
