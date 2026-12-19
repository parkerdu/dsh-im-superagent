import type { InboundMessageEvent } from '../brain/orchestrator-port.ts'
import { extractMediaRefs, imageMarkers, type MediaProxy } from './media-proxy.ts'

/** Keep resource IDs and transient pixels out of the model text and memory ledger. */
export function draftMedia(proxy: MediaProxy | undefined, profile: string, conversation: string,
  source: InboundMessageEvent['source'], context: InboundMessageEvent['context']) {
  if (!source) return { source, context }
  const previous = context.filter(item => item.id !== source.id && item.at <= source.at && !item.own)
  const quoted = previous.find(item => item.id === source.replyTo)
  const adjacent = previous.slice(-2).reverse().filter(item => item.senderId === source.senderId && source.at - item.at <= 300_000)
  const candidates = [source, ...(quoted ? [quoted] : adjacent)]
  const targets = candidates.flatMap(item => extractMediaRefs(item.text).mediaIds.map(resourceId =>
    ({ profile, conversation, messageId: item.id, resourceId })))
  const missing = /\[图片(?:消息)?\](?!\()/u.test(source.text) || /\[图片(?:消息)?\]\(mediaId=/u.test(source.text) && !targets.some(t => t.messageId === source.id)
  const clean = <T extends { text: string }>(item: T) => ({ ...item, text: imageMarkers(item.text) })
  return {
    source: clean(source), context: context.map(clean),
    loadImages: !targets.length && !missing ? undefined : async (signal: AbortSignal) => {
      if (missing || targets.filter(t => t.messageId === source.id).length > 3) return
      const images = []
      for (const target of targets.slice(0, 3)) {
        signal.throwIfAborted()
        const image = await proxy?.fetch(target, signal)
        if (image) images.push({ data: image.body, mediaType: image.type, messageId: target.messageId })
        else if (target.messageId === source.id || target.messageId === source.replyTo) return
      }
      return images
    },
  }
}
