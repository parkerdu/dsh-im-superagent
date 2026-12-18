import { useEffect, useState } from 'react'
import { Icon } from './controls.tsx'

const proxy = /^\/orchestrator\/api\/dingtalk\/(?:avatar|media)\/[A-Za-z0-9_-]{32}$/
const bitmap = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const queued: (() => void)[] = []
let active = 0

export function loadProtectedImage(path: string, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const start = async () => {
      if (signal.aborted) { reject(signal.reason); return }
      active++
      try {
        const response = await fetch(path, { signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
          referrerPolicy: 'no-referrer', headers: { 'X-Orchestrator-Request': '1' } })
        if (!response.ok || !bitmap.has(response.headers.get('content-type') ?? '')) throw new Error('Image unavailable')
        resolve(await response.blob())
      } catch (error) { reject(error) }
      finally {
        active--
        while (active < 4 && queued.length) queued.shift()!()
      }
    }
    if (active < 4) void start()
    else if (queued.length < 128) queued.push(() => { void start() })
    else reject(new Error('Image queue full'))
  })
}

function AvatarImage({ path, onError }: { path: string; onError: (path: string) => void }) {
  const [image, setImage] = useState<{ path: string; url: string }>()
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    void loadProtectedImage(path, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])).then(body => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(body)
      setImage({ path, url })
    }).catch(() => { if (!controller.signal.aborted) onError(path) })
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url) }
  }, [path, onError])
  return image?.path === path ? <img src={image.url} alt="" decoding="async" onError={() => onError(path)} /> : null
}

type ServiceKind = 'security' | 'live' | 'notice' | 'support' | 'topic' | 'bot'
function detectService(name: string): ServiceKind | undefined {
  if (/账号安全|安全提醒|管理助手/.test(name)) return 'security'
  if (/直播助手|直播间/.test(name)) return 'live'
  if (/工作通知|考勤|审批|系统通知/.test(name)) return 'notice'
  if (/服务直通车|钉钉小蜜|客服|项目助手|助手/.test(name)) return 'support'
  if (/话题圈|全员群|全员话题/.test(name)) return 'topic'
  if (/机器人|(?:\b|_)bot(?:\b|$)/i.test(name)) return 'bot'
}

function ServiceGlyph({ kind }: { kind: ServiceKind }) {
  switch (kind) {
    case 'security':
      return <svg viewBox="0 0 24 24" className="ding-service-svg"><path d="M12 3.2 5.2 6v5.2c0 4.5 2.9 8.3 6.8 9.6 3.9-1.3 6.8-5.1 6.8-9.6V6L12 3.2Z" fill="currentColor" opacity="0.22"/><path d="M12 4.2 6.2 6.6v4.6c0 3.9 2.4 7.2 5.8 8.5 3.4-1.3 5.8-4.6 5.8-8.5V6.6L12 4.2Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/><path d="m9.2 12 1.9 1.9 3.8-3.9" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"/></svg>
    case 'live':
      return <svg viewBox="0 0 24 24" className="ding-service-svg"><rect x="4" y="6.5" width="11.5" height="11" rx="2.4" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="m15.5 10.5 4.3-2.5v8l-4.3-2.5Z" fill="currentColor"/><circle cx="8.2" cy="10.2" r="1.3" fill="currentColor"/></svg>
    case 'notice':
      return <svg viewBox="0 0 24 24" className="ding-service-svg"><path d="M12 4.2a5.2 5.2 0 0 0-5.2 5.2v2.9L5.2 15a1 1 0 0 0 .85 1.5h11.9a1 1 0 0 0 .85-1.5l-1.6-2.7V9.4A5.2 5.2 0 0 0 12 4.2Z" fill="currentColor" opacity="0.22" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/><path d="M9.8 18.2a2.4 2.4 0 0 0 4.4 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
    case 'support':
      return <svg viewBox="0 0 24 24" className="ding-service-svg"><path d="M5.5 12.2a6.5 6.5 0 0 1 13 0v4.3a2 2 0 0 1-2 2h-1.5v-5.5h2.2M5.5 13h2.2v5.5H6.5a2 2 0 0 1-2-2v-1.5a2 2 0 0 1 1-2Z" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"/><path d="M10.5 19.5h3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
    case 'topic':
      return <svg viewBox="0 0 24 24" className="ding-service-svg"><path d="M9.5 5.5 7.5 18.5M16.5 5.5l-2 13M5 9.5h14.5M4.5 14.5H19" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
    case 'bot':
      return <svg viewBox="0 0 24 24" className="ding-service-svg"><rect x="5" y="7.5" width="14" height="10.5" rx="3" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M12 4.2v3.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/><circle cx="9.4" cy="12.6" r="1.2" fill="currentColor"/><circle cx="14.6" cy="12.6" r="1.2" fill="currentColor"/><path d="M9.5 15.5h5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>
  }
}

function shortInitials(value: string): string {
  const letters = [...value].filter(char => /[\p{L}\p{N}]/u.test(char))
  return (letters.some(char => /\p{Script=Han}/u.test(char)) ? letters.slice(-2) : letters.slice(0, 2)).join('')
}

function hashTone(value: string): number {
  let hash = 0
  for (const ch of value) hash = ((hash << 5) - hash + (ch.codePointAt(0) ?? 0)) | 0
  return Math.abs(hash) % 6
}

export function ImAvatar({ name, group, avatarUrl, memberAvatars, size = 'md' }: {
  name: string; group?: boolean; avatarUrl?: string; memberAvatars?: string[]; size?: 'sm' | 'md' | 'lg'
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const [reject] = useState(() => (path: string) => setFailed(current => current.has(path) ? current : new Set([...current, path])))
  const allowed = (path: string) => proxy.test(path) && !failed.has(path)
  const photo = avatarUrl && allowed(avatarUrl) ? avatarUrl : undefined
  const members = group && !photo ? [...new Set(memberAvatars?.filter(allowed))].slice(0, 4) : []
  const collage = members.length >= 2
  const service = !photo && !collage ? detectService(name) : undefined
  const commaParts = group && !photo && !collage && !service ? name.split(/[,，、]/).map(s => s.trim()).filter(Boolean) : []
  const tileNames = commaParts.length >= 2 ? commaParts.slice(0, 4).map(part => ({ label: shortInitials(part).slice(-1) || part[0]!, tone: hashTone(part) })) : []
  const initials = shortInitials(name)
  const tone = hashTone(name)
  const mode = photo ? 'photo' : collage ? 'collage' : service ? 'service' : initials ? 'initials' : 'icon'
  return <span className={`ding-avatar im-av ${size}`} aria-hidden="true" data-tone={tone} data-group={group ? 'true' : undefined}
    data-service={service} data-mode={mode}>
    {service ? <span className="ding-avatar-service"><ServiceGlyph kind={service} /></span>
      : tileNames.length >= 2 ? <span className="ding-avatar-tiles" data-count={tileNames.length}>
          {tileNames.map((tile, idx) => <span key={idx} className="ding-tile" data-tone={tile.tone}>{tile.label}</span>)}
        </span>
      : <span className="ding-avatar-fallback">{initials || <Icon name={group ? 'group' : 'user'} />}</span>}
    {photo ? <AvatarImage key={photo} path={photo} onError={reject} /> : collage &&
      <span className="ding-avatar-grid" data-count={members.length}>{members.map(path =>
        <span key={path}><AvatarImage path={path} onError={reject} /></span>)}</span>}
  </span>
}
export { ImAvatar as DingAvatar }
