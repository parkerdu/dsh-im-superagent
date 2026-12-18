// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { MediaProxy, detectBitmap, extractMediaRefs, mediaPrefix } from '../../src/im-core/media-proxy.ts'
import { ImAvatar } from '../../src/client/ding-avatar.tsx'
import { MessageBody, QuoteBar } from '../../src/client/im/message-render.tsx'
import { formatChatPreview, type T } from '../../src/client/text.ts'
import { zh } from '../../src/client/locales.ts'

afterEach(() => vi.unstubAllGlobals())

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGZ0AAAAASUVORK5CYII=', 'base64')
const t = ((key: string) => zh[key as keyof typeof zh] ?? key) as unknown as T

it('enforces profile scoping, resource validation, single-flight caching and bitmap verification in MediaProxy', async () => {
  const signal = new AbortController().signal
  let now = 1000
  const fetcher = vi.fn(async () => ({ type: 'image/png' as const, body: png }))
  const proxy = new MediaProxy(signal, fetcher, () => now)

  expect(proxy.register({ profile: 'p1', conversation: '../escape', messageId: 'm1', resourceId: '@validMedia12345' })).toBeUndefined()
  expect(proxy.register({ profile: 'p1', conversation: 'c1', messageId: 'm1', resourceId: 'http://evil.test/x' })).toBeUndefined()
  expect(proxy.register({ profile: 'p1', conversation: 'c1', messageId: 'm1', resourceId: '@valid/../../etc' })).toBeUndefined()

  const path = proxy.register({ profile: 'p1', conversation: 'c1', messageId: 'm1', resourceId: '@lQjPJwP12345678' })
  expect(path).toMatch(new RegExp(`^${mediaPrefix.replaceAll('/', '\\/')}[A-Za-z0-9_-]{32}$`))
  const key = path!.slice(mediaPrefix.length)

  expect(await proxy.read('p2', key, signal)).toBeUndefined()
  expect(await proxy.read('p1', 'bad', signal)).toBeUndefined()
  const [first, second] = await Promise.all([proxy.read('p1', key, signal), proxy.read('p1', key, signal)])
  expect(first).toEqual({ type: 'image/png', body: png })
  expect(second).toEqual({ type: 'image/png', body: png })
  expect(fetcher).toHaveBeenCalledTimes(1)

  expect(detectBitmap(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined()
  expect(detectBitmap(png)).toBe('image/png')
  expect(extractMediaRefs('前缀 [图片消息](mediaId=@lQjPJwP12345678) 和 ![image]($iwEL1234567890)')).toEqual({
    mediaIds: ['@lQjPJwP12345678', '$iwEL1234567890'], urls: [],
  })
})

it('formats previews without mediaId/markdown noise and renders image thumbnails, lightbox, rich cards, quotes and service avatars', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  expect(formatChatPreview(t, '[图片消息](mediaId=@lQjPJwP1234567890)')).toBe('[图片]')
  expect(formatChatPreview(t, '### ⛵ **测试公告** [查看详情](https://example.test/a)')).toBe('⛵ 测试公告 查看详情')
  expect(formatChatPreview(t, '![image]($iwELAqNwbmc123456789)')).toBe('[图片]')

  const mediaUrl = mediaPrefix + 'M'.repeat(32)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(png, { headers: { 'content-type': 'image/png' } })))
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:media-fixture', revokeObjectURL: vi.fn() }))

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<>
        <MessageBody message={{ id: 'm1', conversation: 'c1', at: 1, sender: 'Peer', senderId: 'u1', own: false, mentioned: false,
          text: '[图片消息](mediaId=@lQjPJwP12345678)', media: { '@lQjPJwP12345678': mediaUrl } }} />
        <MessageBody message={{ id: 'm2', conversation: 'c1', at: 2, sender: 'Notice', senderId: 'u2', own: false, mentioned: false,
          text: '[考勤打卡]：手机就能打卡\n[点击查看详情](dingtalk://dingtalkclient/page/note?sharedNoteId=abc&amp;colorValue=)' }} />
        <QuoteBar message={{ id: 'm3', conversation: 'c1', at: 3, sender: 'Me', senderId: 'me', own: true, mentioned: false,
          text: '收到', replyTo: 'm0', replyQuote: { sender: '王小二', text: '[图片消息](mediaId=@lQjPJwP99999999)' } }} t={t} onJump={() => {}} />
        <ImAvatar name="钉钉管理助手" />
        <ImAvatar name="张三,李四" group />
      </>)
    })
    expect(container.textContent).not.toContain('mediaId=')
    expect(container.textContent).not.toContain('dingtalk://')
    expect(container.querySelector('.dt-img-thumb img')).toBeTruthy()
    expect(container.querySelector('.dt-rich-card.kind-notice .dt-rich-card-badge')?.textContent).toBe('考勤打卡')
    expect(container.querySelector('.dt-quote-sender')?.textContent).toBe('王小二')
    expect(container.querySelector('.dt-quote-text')?.textContent).toBe('[图片]')
    expect(container.querySelector('.ding-avatar[data-service="security"]')).toBeTruthy()
    expect(container.querySelectorAll('.ding-avatar-tiles .ding-tile')).toHaveLength(2)

    await act(async () => { (container.querySelector('.dt-img-thumb') as HTMLButtonElement).click() })
    expect(document.querySelector('.dt-lightbox-backdrop[role="dialog"]')).toBeTruthy()
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('.dt-lightbox-backdrop')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
