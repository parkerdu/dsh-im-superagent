import { useEffect } from 'react'
import type { Draft } from '../../im-core/types.ts'
import { ApiError } from '../api.ts'
import { inlines } from '../markdown.ts'
import type { T } from '../text.ts'

export const DINGTALK_POLL = 1800
export const time = (at: number, t: T, date = false) => new Date(at).toLocaleString(t('lang') === 'en' ? 'en' : 'zh-CN', {
  ...(date ? { month: 'short', day: 'numeric' } : {}), hour: '2-digit', minute: '2-digit',
})
export const countText = (count: number) => count > 99 ? '99+' : count
export const reviewable = (draft: Draft) => ['pending_review', 'stale_pending', 'send_failed', 'blocked_for_review', 'ask_owner'].includes(draft.state)
const gateReasons: Record<string, string> = {
  soul_never_violation: '触及灵魂红线', rule_violation: '触及灵魂红线', policy_timeout: '审稿超时', policy_unavailable: '审稿服务不可用',
  invalid_anchor: '无法核对原消息', invalid_text: '正文为空、过长或含非法字符', inline_image: '不支持内联图片',
  unsafe_link: '链接格式不安全', unverified_url: '原消息和上下文中没有可核验的链接来源',
}
export const gateReason = (code: string) => gateReasons[code] ?? code
export const failureKey = (error: unknown) => {
  if (error instanceof ApiError) {
    if (error.details.dingtalkCode === 'approval_required') return 'ding.error.approvalRequired'
    if (error.details.dingtalkCode === 'approval_invalid') return 'ding.error.approvalInvalid'
    if (error.details.dingtalkCode === 'stale') return 'ding.error.stale'
    if (error.details.dingtalkCode === 'undo_expired') return 'ding.error.undo'
    if (error.details.dingtalkCode === 'peer_id_required') return 'ding.error.peerIdRequired'
    if (error.details.dingtalkCode === 'blocked_for_review') return 'ding.state.blocked_for_review'
    if (error.status === 409) return 'ding.error.conflict'
    if (error.status === 503 || error.status === 0) return 'ding.error.offline'
  }
  return 'ding.error.request'
}
export const modalOpen = () => !!document.querySelector('.dt-modal[aria-modal="true"]')
export function useOutsidePointer(open: boolean, inside: string, close: () => void) {
  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(inside)) close()
    }
    document.addEventListener('pointerdown', pointer)
    return () => document.removeEventListener('pointerdown', pointer)
  }, [open, inside, close])
}

export function RichText({ text }: { text: string }) {
  return <>{inlines(text).map((item, i) => item.kind === 'link'
    ? <a className="dt-link-chip" key={i} href={item.url} title={item.url} rel="noopener noreferrer" target="_blank">{item.text}</a>
    : item.kind === 'bold' ? <strong key={i}>{item.text}</strong> : item.text)}</>
}

export function Toggle({ label, checked, disabled, toggle }: {
  label: string; checked: boolean; disabled?: boolean; toggle: () => void
}) {
  return <button className={'dt-switch' + (checked ? ' on' : '')} role="switch" aria-label={label}
    aria-checked={checked} disabled={disabled} onClick={toggle} />
}
