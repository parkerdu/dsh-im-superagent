import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatMessage } from '../../im-core/types.ts'
import { loadProtectedImage } from '../ding-avatar.tsx'
import { formatChatPreview, type T } from '../text.ts'

const proxyPattern = /^\/orchestrator\/api\/dingtalk\/(?:avatar|media)\/[A-Za-z0-9_-]{32}$/
const mediaTokenPattern = /!?\[(?:图片消息|图片|image|img|photo|picture)\]\((?:mediaId=)?([^)\s]+)\)/gi

const unescapeText = (value: string) => value.replace(/\\([\\.:_*\-[\]()])/g, '$1').replace(/&amp;/g, '&')

function ImageLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return createPortal(
    <div className="dt-lightbox-backdrop" role="dialog" aria-modal="true" aria-label={alt || '图片预览'} onClick={onClose}>
      <div className="dt-lightbox-stage" onClick={event => event.stopPropagation()}>
        <img src={src} alt={alt} className="dt-lightbox-img" />
        <button type="button" className="dt-lightbox-close" aria-label="关闭预览" onClick={onClose}>×</button>
      </div>
    </div>,
    document.body,
  )
}

function ImageTile({ path, alt }: { path?: string; alt: string }) {
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'failed'>(path && proxyPattern.test(path) ? 'loading' : 'failed')
  const [loaded, setLoaded] = useState<{ path: string; url: string }>()
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(false)

  useEffect(() => {
    if (!path || !proxyPattern.test(path)) { setState('failed'); return }
    setZoom(false)
    setState('loading')
    const controller = new AbortController()
    let url: string | undefined
    void loadProtectedImage(path, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])).then(blob => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setLoaded({ path, url })
      setState('ready')
    }).catch(() => { if (!controller.signal.aborted) setState('failed') })
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url) }
  }, [path, attempt])

  if (state === 'ready' && loaded && loaded.path === path) {
    const blobUrl = loaded.url
    return <>
      <button type="button" className="dt-img-thumb" onClick={() => setZoom(true)} title="点击放大查看图片">
        <img src={blobUrl} alt={alt} decoding="async" onError={() => setState('failed')} />
      </button>
      {zoom && <ImageLightbox src={blobUrl} alt={alt} onClose={() => setZoom(false)} />}
    </>
  }
  if (state === 'loading') {
    return <span className="dt-img-placeholder loading" role="status" aria-label="正在加载图片">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.6"/><circle cx="9" cy="10" r="1.4" fill="currentColor"/><path d="m5 17 4.2-4.2 3 2.8 2.8-2.6 4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
      <span>图片加载中…</span>
    </span>
  }
  return <span className="dt-img-placeholder" data-media-fallback="true">
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.6"/><circle cx="9" cy="10" r="1.4" fill="currentColor"/><path d="m5 17 4.2-4.2 3 2.8 2.8-2.6 4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
    <span className="dt-img-copy"><strong>图片</strong><small>{path ? '暂未加载，可重试' : '图片消息'}</small></span>
    {path && <button type="button" className="dt-img-retry" onClick={() => setAttempt(n => n + 1)}>重试</button>}
  </span>
}

function InlineLine({ text }: { text: string }) {
  const parts: (string | JSX.Element)[] = []
  const token = /\[([^\]\n]+)\]\(((?:https?|dingtalk):\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`|(@[\p{L}\p{N}_-]{1,24})/gu
  let last = 0
  let key = 0
  for (const match of text.matchAll(token)) {
    const start = match.index ?? 0
    if (start > last) parts.push(unescapeText(text.slice(last, start)))
    if (match[1] !== undefined && match[2] !== undefined) {
      const label = unescapeText(match[1])
      const href = match[2].replace(/&amp;/g, '&')
      if (/^https?:\/\//i.test(href)) {
        parts.push(<a key={key++} className="dt-link-chip" href={href} title={href} rel="noopener noreferrer" target="_blank">{label}</a>)
      } else {
        parts.push(<span key={key++} className="dt-deep-link" title="请在钉钉客户端查看">{label}</span>)
      }
    } else if (match[3] !== undefined) {
      parts.push(<strong key={key++}>{unescapeText(match[3])}</strong>)
    } else if (match[4] !== undefined) {
      parts.push(<code key={key++} className="dt-inline-code">{match[4]}</code>)
    } else if (match[5] !== undefined) {
      parts.push(<span key={key++} className="dt-at-mention">{match[5]}</span>)
    }
    last = start + match[0].length
  }
  if (last < text.length) parts.push(unescapeText(text.slice(last)))
  return <>{parts}</>
}

interface ParsedCard {
  kind: 'notice' | 'doc' | 'card' | 'live' | 'link' | 'markdown'
  badge: string
  title: string
  body: string
  action?: { label: string; href: string; external: boolean }
  images: string[]
}

function parseRichCard(text: string): ParsedCard | undefined {
  const trimmed = text.trim()
  if (!trimmed) return
  const images: string[] = []
  const withoutImages = trimmed.replace(mediaTokenPattern, (_m, ref: string) => { images.push(ref.trim()); return '' }).trim()

  // Extract trailing action link if present
  let action: ParsedCard['action']
  const actionMatch = withoutImages.match(/\[([^\]\n]{2,32})\]\(((?:https?|dingtalk):\/\/[^)\s]+)\)\s*$/i)
  const extractAction = (source: string) => {
    const m = source.match(/\[([^\]\n]{2,32})\]\(((?:https?|dingtalk):\/\/[^)\s]+)\)\s*$/i)
    if (!m) return source
    const href = m[2]!.replace(/&amp;/g, '&')
    action = { label: unescapeText(m[1]!), href, external: /^https?:\/\//i.test(href) }
    return source.slice(0, m.index).trim()
  }

  // 1. Bracketed DingTalk structured messages: [考勤打卡], [文档], [互动卡片], [审批], [工作通知]
  const tagMatch = withoutImages.match(/^\[(考勤打卡|文档|互动卡片|审批|日程|工作通知|直播)\][:：\s]*([\s\S]*)$/)
  if (tagMatch) {
    const tag = tagMatch[1]!
    const rest = extractAction(tagMatch[2]!.trim())
    const lines = rest.split('\n').map(l => l.trim()).filter(Boolean)
    const kind = tag === '文档' ? 'doc' : tag === '互动卡片' ? 'card' : tag === '直播' ? 'live' : 'notice'
    return { kind, badge: tag, title: unescapeText(lines[0] ?? tag), body: lines.slice(1).join('\n'), action, images }
  }

  // 2. Markdown bulletin / broadcast card starting with ### heading
  const headingMatch = withoutImages.match(/^#{1,4}\s+([^\n]+)(?:\n+([\s\S]*))?$/)
  if (headingMatch) {
    const title = unescapeText(headingMatch[1]!.replace(/\*\*/g, '').trim())
    const rest = extractAction((headingMatch[2] ?? '').trim())
    const isLive = /直播/.test(title + rest)
    return { kind: isLive ? 'live' : 'markdown', badge: isLive ? '直播通知' : '富文本卡片', title, body: rest, action, images }
  }

  // 3. Standalone rich notice with trailing action button (e.g. live replay / shared note)
  if (actionMatch && withoutImages.length > actionMatch[0].length + 12 && /详情|回放|介绍|查看|进群|打开/.test(actionMatch[1]!)) {
    const bodyText = extractAction(withoutImages)
    const lines = bodyText.split('\n').map(l => l.trim()).filter(Boolean)
    const isLive = /直播/.test(bodyText + actionMatch[1]!)
    return {
      kind: isLive ? 'live' : 'link',
      badge: isLive ? '直播通知' : '钉钉卡片',
      title: unescapeText((lines[0] ?? '').slice(0, 68)),
      body: lines.length > 1 ? lines.slice(1).join('\n') : '',
      action,
      images,
    }
  }
}

export function isFramelessMessage(message: ChatMessage): boolean {
  if (message.replyTo) return false
  if (parseRichCard(message.text)) return true
  mediaTokenPattern.lastIndex = 0
  if (!mediaTokenPattern.test(message.text)) return false
  mediaTokenPattern.lastIndex = 0
  return message.text.replace(mediaTokenPattern, '').trim() === ''
}

export function QuoteBar({ message, quoted, t, onJump }: {
  message: ChatMessage; quoted?: ChatMessage; t: T; onJump: () => void
}) {
  const sender = quoted?.sender || message.replyQuote?.sender
  const rawText = quoted?.text || message.replyQuote?.text
  const excerpt = rawText ? formatChatPreview(t, rawText) : t('ding.reference')
  return <button type="button" className="dt-quote-bar" onClick={onJump}>
    {sender && <strong className="dt-quote-sender">{sender}</strong>}
    <span className="dt-quote-text">{excerpt}</span>
  </button>
}

export function MessageBody({ message }: { message: ChatMessage }) {
  const text = message.text
  const card = parseRichCard(text)
  if (card) {
    return <div className={`dt-rich-card kind-${card.kind}`}>
      <div className="dt-rich-card-head">
        <span className="dt-rich-card-badge">{card.badge}</span>
      </div>
      <div className="dt-rich-card-body">
        {card.title && <strong className="dt-rich-card-title"><InlineLine text={card.title} /></strong>}
        {card.body && <div className="dt-rich-card-text">
          {card.body.split('\n').map((line, i) => <p key={i}><InlineLine text={line.replace(/^[-*]\s+/, '• ')} /></p>)}
        </div>}
        {card.images.length > 0 && <div className="dt-rich-card-media">
          {card.images.map((ref, i) => <ImageTile key={`${ref}-${i}`} path={message.media?.[ref]} alt={card.title || '图片'} />)}
        </div>}
      </div>
      {card.action && <div className="dt-rich-card-foot">
        {card.action.external
          ? <a className="dt-rich-card-cta" href={card.action.href} rel="noopener noreferrer" target="_blank">{card.action.label} →</a>
          : <span className="dt-rich-card-cta muted" title="需在钉钉客户端打开">{card.action.label} · 钉钉端查看</span>}
      </div>}
    </div>
  }

  // Segment ordinary text with inline images (eliminating all raw mediaId= syntax!)
  const segments: JSX.Element[] = []
  let last = 0
  let index = 0
  for (const match of text.matchAll(mediaTokenPattern)) {
    const start = match.index ?? 0
    const before = text.slice(last, start)
    if (before.trim()) segments.push(<span key={index++} className="dt-text-run"><InlineLine text={before} /></span>)
    const ref = match[1]!.trim()
    segments.push(<ImageTile key={index++} path={message.media?.[ref]} alt="图片消息" />)
    last = start + match[0].length
  }
  const tail = text.slice(last)
  if (tail || segments.length === 0) {
    const cleaned = tail.replace(/\[(?:图片消息|image)\]/gi, '').trim()
    if (cleaned) segments.push(<span key={index++} className="dt-text-run"><InlineLine text={tail} /></span>)
    else if (segments.length === 0 && /\[(?:图片消息|image)\]/i.test(text)) {
      segments.push(<ImageTile key={index++} path={undefined} alt="图片消息" />)
    } else if (segments.length === 0) {
      segments.push(<span key={index++} className="dt-text-run"><InlineLine text={text} /></span>)
    }
  }
  return <>{segments}</>
}
