import type { ReleaseChange } from '../../../im-core/auto-release.ts'
import { useRef, useState } from 'react'
import { usePoll } from '../../api.ts'
import { usePanel } from '../../provider.tsx'
import { DINGTALK_POLL, failureKey } from '../../im/shared.tsx'

export function usePolicy() {
  const { im, t, notify } = usePanel()
  const poll = usePoll(async () => {
    const [status, settings, replies] = await Promise.all([
      im('GET im/status'), im('GET im/:channel/settings'), im('GET im/:channel/replies'),
    ])
    return { status, settings, replies: replies.items }
  }, [im], DINGTALK_POLL)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const { settings, status, replies } = poll.data ?? {}
  const channel = status?.channels[0]
  const profile = channel?.account?.profile
  const mode = poll.error || settings?.mode !== status?.mode ? undefined : status?.mode
  const run = async (action: () => Promise<unknown>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    try { await action() }
    catch (error) { notify(t(failureKey(error))) }
    finally {
      await poll.reload()
      lock.current = false
      setBusy(false)
    }
  }
  const stop = async () => {
    try {
      await im('POST im/emergency-stop')
      notify('已暂停所有会话的一键放行')
    } catch { notify('急停未确认，请立即核对放行列表') }
    finally { await poll.reload() }
  }
  return {
    mode, settings, status, channel, profile, busy, stop, replies: replies ?? [], reload: poll.reload, error: poll.error,
    label: mode === 'drill' ? '安全演练' : mode === 'normal' ? '正常协作' : '状态待确认',
    armed: !!settings && !settings.releasePaused && (settings.releasePolicy.globalEnabled || !!settings.releasePolicy.whitelist.length),
    changeRelease: (change: ReleaseChange, confirmed: boolean) => run(() =>
      im('POST im/:channel/release-policy', { body: { profile, ...change, confirmed } })),
    canSend: mode === 'normal' && channel?.connectionState === 'connected' && !busy,
    setMode: (mode: 'normal' | 'drill') => run(() => im('POST im/mode', { body: { mode } })),
    release: (id: string, enabled: boolean) => run(() => im('POST im/:channel/conversations/:id/auto-release',
      { id, body: { profile, enabled, confirmed: enabled } })),
    block: (id: string, blocked: boolean) => run(() => im('POST im/:channel/conversations/:id/block', { id, body: { profile, blocked } })),
    filter: (body: { filterEnterpriseBots?: boolean; filterServiceAccounts?: boolean }) => run(() => im('PATCH im/:channel/settings', { body })),
  }
}
export type Policy = ReturnType<typeof usePolicy>
export type Panel = 'directory' | 'settings' | undefined
