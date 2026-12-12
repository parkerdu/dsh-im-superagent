// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { DingAvatar } from '../src/client/ding-avatar.tsx'

afterEach(() => vi.unstubAllGlobals())
it('uses protected photos and member collages, then falls back to initials or the group icon', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const proxy = '/orchestrator/api/dingtalk/avatar/'
  const photo = proxy + 'A'.repeat(32)
  const members = ['B', 'C', 'D', 'E'].map(value => proxy + value.repeat(32))
  const fetch = vi.fn(async () => new Response('Synthetic bitmap', { headers: { 'content-type': 'image/png' } }))
  vi.stubGlobal('fetch', fetch)
  const objectUrls = vi.fn(() => 'blob:fixture')
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: objectUrls, revokeObjectURL: vi.fn() }))
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<><DingAvatar name="雁归" group avatarUrl={photo} memberAvatars={members} />
        <DingAvatar name="Yvan" avatarUrl="https://example.com/avatar.png" /><DingAvatar name="#!? " group /></>)
    })
    const modes = () => [...container.querySelectorAll('.ding-avatar')].map(item => item.getAttribute('data-mode'))
    const fail = async (images: Element[]) => act(async () => {
      images.forEach(image => image.dispatchEvent(new Event('error')))
    })
    expect(modes()).toEqual(['photo', 'initials', 'icon'])
    expect(container.children[1]?.textContent).toBe('Yv')
    expect(container.children[2]?.querySelector('svg')).toBeTruthy()
    expect(fetch).toHaveBeenCalledExactlyOnceWith(photo, expect.objectContaining({
      mode: 'same-origin', redirect: 'error', headers: { 'X-Orchestrator-Request': '1' },
    }))
    await fail([...container.querySelectorAll('img')])
    expect(modes()).toEqual(['collage', 'initials', 'icon'])
    expect(container.querySelectorAll('.ding-avatar-grid img')).toHaveLength(4)
    await fail([...container.querySelectorAll('.ding-avatar-grid img')].slice(0, 3))
    expect(modes()).toEqual(['initials', 'initials', 'icon'])
    expect(container.children[0]?.textContent).toBe('雁归')
    expect(container.querySelectorAll('img')).toHaveLength(0)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
