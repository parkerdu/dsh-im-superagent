import { useEffect, useState } from 'react'
import { Icon } from './controls.tsx'

const proxy = /^\/orchestrator\/api\/dingtalk\/avatar\/[A-Za-z0-9_-]{32}$/
const bitmap = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const queued: (() => void)[] = []
let active = 0

function loadAvatar(path: string, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const start = async () => {
      if (signal.aborted) { reject(signal.reason); return }
      active++
      try {
        const response = await fetch(path, { signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
          referrerPolicy: 'no-referrer', headers: { 'X-Orchestrator-Request': '1' } })
        if (!response.ok || !bitmap.has(response.headers.get('content-type') ?? '')) throw new Error('Avatar unavailable')
        resolve(await response.blob())
      } catch (error) { reject(error) }
      finally {
        active--
        while (active < 3 && queued.length) queued.shift()!()
      }
    }
    if (active < 3) void start()
    else if (queued.length < 128) queued.push(() => { void start() })
    else reject(new Error('Avatar queue full'))
  })
}

function AvatarImage({ path, onError }: { path: string; onError: (path: string) => void }) {
  const [image, setImage] = useState<{ path: string; url: string }>()
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    void loadAvatar(path, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])).then(body => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(body)
      setImage({ path, url })
    }).catch(() => { if (!controller.signal.aborted) onError(path) })
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url) }
  }, [path, onError])
  return image?.path === path ? <img src={image.url} alt="" decoding="async" onError={() => onError(path)} /> : null
}

export function ImAvatar({ name, group, avatarUrl, memberAvatars }: {
  name: string; group?: boolean; avatarUrl?: string; memberAvatars?: string[]
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const [reject] = useState(() => (path: string) => setFailed(current => current.has(path) ? current : new Set([...current, path])))
  const allowed = (path: string) => proxy.test(path) && !failed.has(path)
  const photo = avatarUrl && allowed(avatarUrl) ? avatarUrl : undefined
  const members = group && !photo ? [...new Set(memberAvatars?.filter(allowed))].slice(0, 4) : []
  const collage = members.length >= 2
  const letters = [...name].filter(char => /[\p{L}\p{N}]/u.test(char))
  const initials = (letters.some(char => /\p{Script=Han}/u.test(char)) ? letters.slice(-2) : letters.slice(0, 2)).join('')
  const tone = (letters[0]?.codePointAt(0) ?? 0) % 4
  return <span className="ding-avatar im-av md" aria-hidden="true" data-tone={tone}
    data-mode={photo ? 'photo' : collage ? 'collage' : initials ? 'initials' : 'icon'}>
    <span className="ding-avatar-fallback">{initials || <Icon name={group ? 'group' : 'user'} />}</span>
    {photo ? <AvatarImage key={photo} path={photo} onError={reject} /> : collage &&
      <span className="ding-avatar-grid">{members.map(path =>
        <span key={path}><AvatarImage path={path} onError={reject} /></span>)}</span>}
  </span>
}
export { ImAvatar as DingAvatar }
