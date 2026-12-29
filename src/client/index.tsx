/** Browser plugin entry point registering the sidebar icon, main management panel, draft return overlay, and Plugin Manager config view. */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { App } from './app.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { en, zh } from './locales.ts'
import type { T } from './text.ts'

type ClientContext = Context & { sessions: ISessions; layout?: ILayout }
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
const ENTRY = 'dsh-superagent'
const DRAFT_PREFIX = 'im-draft-'
const NOOP_SUBSCRIBE = () => () => {}

const OVERLAY_CSS = `
.im-draft-return-bar {
  position: fixed;
  top: 9px;
  right: 128px;
  z-index: 60;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-primary, light-dark(rgba(15, 23, 42, 0.12), rgba(255, 255, 255, 0.14)));
  background: var(--dsw-alias-bg-elevated, light-dark(rgba(255, 255, 255, 0.94), rgba(28, 31, 38, 0.94)));
  color: var(--dsw-alias-label-primary, light-dark(#1D2129, #E9EDF3));
  font: 500 12px/1 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  box-shadow: 0 2px 8px light-dark(rgba(15, 23, 42, 0.06), rgba(0, 0, 0, 0.28));
  backdrop-filter: blur(10px);
  cursor: pointer;
  transition: transform 140ms ease, background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.im-draft-return-bar:hover {
  border-color: var(--dsw-alias-state-business-primary, light-dark(#007FFF, #60A5FA));
  color: var(--dsw-alias-state-business-primary, light-dark(#007FFF, #60A5FA));
  transform: translateY(-1px);
}
`

function HammerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 3.5h9l3.5 1.75v2.5L15 9.5H6a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z" /><path d="M10 9.5v10.25a1.75 1.75 0 0 0 3.5 0V9.5" /><path d="M10 15.5h3.5" />
  </svg>
}

function readActiveDraftSessionId(snapshot: unknown): string | null {
  const byId = (snapshot as { byId?: Record<string, { id?: string; retainedBy?: { mainView?: number } }> } | undefined)?.byId
  if (!byId) return null
  for (const row of Object.values(byId)) {
    if ((row?.retainedBy?.mainView ?? 0) > 0 && row?.id && String(row.id).startsWith(DRAFT_PREFIX)) return String(row.id)
  }
  return null
}

/** Lightweight floating return pill shown only while inspecting an `im-draft-*` DSH Session. */
function DraftReturnOverlay({ ctx, t }: { ctx: ClientContext; t: T }) {
  const layout = (typeof ctx.get === 'function' ? ctx.get('layout') : undefined) as ILayout | undefined ?? ctx.layout
  const listStore = ctx.sessions?.list
  const subscribeList = useCallback((listener: () => void) =>
    typeof listStore?.subscribe === 'function' ? listStore.subscribe(listener) : NOOP_SUBSCRIBE(), [listStore])
  const draftSessionId = useSyncExternalStore(subscribeList, () => readActiveDraftSessionId(listStore?.getSnapshot()))

  const panelStore = layout?.panelInfo
  const subscribePanel = useCallback((listener: () => void) =>
    typeof panelStore?.subscribe === 'function' ? panelStore.subscribe(listener) : NOOP_SUBSCRIBE(), [panelStore])
  const activePanelId = useSyncExternalStore(subscribePanel, () => panelStore?.getSnapshot()?.activePanelId)

  if (!layout || activePanelId !== null || !draftSessionId) return null

  return <>
    <style>{OVERLAY_CSS}</style>
    <button type="button" className="im-draft-return-bar" data-testid="return-dingtalk-session"
      onClick={() => layout.selectPanel(PANEL_ID)}>
      <span aria-hidden>←</span>
      <span>{t('ding.returnDingtalk')}</span>
    </button>
  </>
}

/** Mounted panel wrapper; cancels any pending Session navigation when a new one starts or the panel unmounts. */
function Mounted({ ctx, t }: { ctx: ClientContext; t: T }) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  const openSession = useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController(); pending.current = request
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, request.signal)
    } catch (error) {
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      throw error
    }
  }, [ctx, t])
  const form = usePageForm(ctx.get('configForms')?.get<Record<string, unknown>>(ENTRY))
  return <App t={t} openSession={openSession} deploymentForm={form} />
}

export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace', 'layout']
/** Registers the panel, sidebar icon, draft-session return overlay, and Plugin Manager config view; `configForms` is optional. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => t('panel'), locale: NS }, HammerIcon))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'dsh-superagent-return-dingtalk', order: 20, locale: NS },
    (props: { t: T }) => <DraftReturnOverlay ctx={ctx} t={props.t} />))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `dsh-im-superagent#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
}
