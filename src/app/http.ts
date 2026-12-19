/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { DingTalkError, type DingTalk } from '../dingtalk/service.ts'
import { imRoutes } from './im-http.ts'
import type { LocalPicker } from './local-picker.ts'
import { ProjectionBlocked } from '../brain/memory-port.ts'
import { MemoryConflict, SoulWriteForbidden } from '../brain/memory/store.ts'
import { SkillError } from '../brain/skills-registry.ts'
import { avatarPrefix } from '../dingtalk/avatar.ts'
import { mediaPrefix } from '../im-core/media-proxy.ts'
import { panelDenied, type PanelProof } from '../dingtalk/approval.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'

export interface HttpHost {
  readonly store: Store
  readonly pickLocalSkill?: LocalPicker
  readonly dingtalk?: DingTalk
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  readonly githubProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  if (!size && (req.method === 'DELETE'
    || req.url?.split('?')[0]?.endsWith('/skills/pick-local')
    || req.url?.split('?')[0]?.endsWith('/memory/organize')
    || req.url?.split('?')[0]?.endsWith('/memory/migrate')
    || req.url?.split('?')[0]?.endsWith('/memory/migrate/rollback'))) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
const loopbackPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const magicDns = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/
type OriginRequest = Pick<IncomingMessage, 'headers' | 'method'> & {
  socket?: { remoteAddress?: string }
  headersDistinct?: IncomingMessage['headersDistinct']
}

function requestSource(req: OriginRequest, port: number, protocol: string) {
  const { host, origin, 'x-forwarded-host': forwarded, 'x-forwarded-proto': proto } = req.headers
  if (req.headers['x-orchestrator-request'] !== '1' || req.headers['tailscale-funnel-request'] !== undefined) return
  if (typeof host !== 'string' || !host || host.includes(',') || (req.headersDistinct?.host?.length ?? 1) !== 1) return
  const peer = req.socket?.remoteAddress
  if (peer !== undefined && !loopbackPeers.has(peer)) return
  const local = host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`
  // Forwarded requests must never fall back to the local, Origin-optional path.
  const proxy = forwarded !== undefined || proto !== undefined
  if (!proxy && local) {
    if (origin !== undefined && origin !== `${protocol}//${host}`) return
    return { origin, serve: false }
  }

  if (!peer || !origin || (proxy && proto !== 'https')) return
  const site = req.headers['sec-fetch-site']
  if ((req.method !== 'GET' || site !== undefined) && site !== 'same-origin') return
  const authority = forwarded ?? host
  if (typeof authority !== 'string' || !/^[a-zA-Z0-9.:-]+$/.test(authority)) return
  if (!local && host.toLowerCase() !== authority.toLowerCase()) return
  try {
    const url = new URL(origin)
    // Compare the serialized origin too: URL parsing alone normalizes paths, escapes and credentials.
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== origin.toLowerCase()) return
    if (url.hostname.length > 253 || !magicDns.test(url.hostname) || url.host !== authority.toLowerCase()) return
    return { origin: url.origin, serve: true }
  } catch { return }
}
export function sameOrigin(req: OriginRequest, port: number, protocol = 'http:'): boolean {
  return requestSource(req, port, protocol) !== undefined
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof ProjectionBlocked) return [409, { error: 'blocked' }]
  if (error instanceof SoulWriteForbidden) return [403, { error: error.message }]
  if (error instanceof MemoryConflict) return [409, { error: error.message }]
  if (error instanceof SkillError) return [error.message === 'picker_unavailable' ? 503 : 400, { error: error.message }]
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof DingTalkError) return [error.status, { error: error.code, dingtalkCode: error.code }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null,
    githubProblem: runtime.githubProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github?.login ?? '', feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem, githubProblem: runtime.githubProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
  panel: () => PanelProof
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const Profile = z.string().min(1).max(512)
const ClientMessageId = z.string().min(8).max(128)
const Revision = z.object({ profile: Profile, revision: z.number().int().positive() })
const DraftSend = Revision.extend({ text: z.string().optional(), forceSendIfStale: z.boolean().optional() }).strict()
const ManualSend = z.object({ profile: Profile, text: z.string(), clientMsgId: ClientMessageId, replyToMsgId: z.string().optional() }).strict()
const Grant = z.string().max(128).optional()
const ChatQuery = z.object({ profile: Profile, before: z.coerce.number().int().refine(value => value !== 0).optional() })
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ding = () => {
    if (!runtime.dingtalk) throw new RouteError(404, 'DingTalk workspace unavailable')
    return runtime.dingtalk
  }
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET dingtalk/status': () => runtime.dingtalk?.status() ?? { loggedIn: false, connectionState: 'disconnected', reason: 'disabled' },
    'POST dingtalk/status/refresh': () => ding().refresh(),
    'GET dingtalk/pending': () => runtime.dingtalk?.pending() ?? { count: 0 },
    'GET dingtalk/conversations': ({ query }) => ding().conversations(query.q),
    'POST dingtalk/conversations/refresh': async ({ body }) => {
      const { profile } = z.object({ profile: Profile }).parse(await body())
      return ding().refreshDirectory(profile)
    },
    'GET dingtalk/conversations/:id/messages': ({ params, query }) => {
      const { profile, before } = ChatQuery.parse(query)
      return ding().messages(params.id, profile, before)
    },
    'POST dingtalk/conversations/:id/messages/refresh': async ({ params, body }) => {
      const { profile, onlyIfEmpty } = z.object({ profile: Profile, onlyIfEmpty: z.boolean().optional() }).parse(await body())
      return ding().refreshHistory(params.id, profile, onlyIfEmpty)
    },
    'POST dingtalk/conversations/:id/mark': async ({ params, body }) => {
      const value = z.object({ profile: Profile, pinned: z.boolean().optional(), read: z.boolean().optional() }).parse(await body())
      return ding().mark(params.id, value.profile, value.pinned, value.read)
    },
    'POST dingtalk/conversations/:id/approval': async ({ params, body, panel }) => {
      const auth = panel()
      ding().checkPanel(auth)
      return ding().approve(params.id, 'manual', ManualSend.parse(await body()), auth)
    },
    'POST dingtalk/drafts/:id/approval': async ({ params, body, panel }) => {
      const auth = panel()
      ding().checkPanel(auth)
      return ding().approveDraft(params.id, DraftSend.parse(await body()), auth)
    },
    'POST dingtalk/conversations/:id/send': async ({ params, body, panel }) => {
      const auth = panel()
      ding().checkPanel(auth)
      const { grant, ...input } = ManualSend.extend({ grant: Grant }).parse(await body())
      return ding().manual(params.id, input, auth, grant)
    },
    'POST dingtalk/drafts/:id/send': async ({ params, body, panel }) => {
      const auth = panel()
      ding().checkPanel(auth)
      const { grant, ...input } = DraftSend.extend({ grant: Grant }).parse(await body())
      return ding().send(params.id, input, auth, grant)
    },
    'POST dingtalk/drafts/:id/correct': async ({ params, body }) => {
      const { profile, revision, correctionFeedback } = Revision.extend({ correctionFeedback: z.string() }).parse(await body())
      return ding().correct(params.id, profile, revision, correctionFeedback)
    },
    'POST dingtalk/drafts/:id/dismiss': async ({ params, body }) => {
      const { profile, revision, reason } = Revision.extend({ reason: z.string().trim().max(500).optional() }).parse(await body())
      return ding().dismiss(params.id, profile, revision, reason)
    },
    'POST dingtalk/drafts/:id/restore': async ({ params, body }) => {
      const { profile, revision } = Revision.parse(await body())
      return ding().restore(params.id, profile, revision)
    },
    'POST dingtalk/drafts/:id/regenerate': async ({ params, body }) => {
      const { profile, revision } = Revision.parse(await body())
      return ding().regenerate(params.id, profile, revision)
    },
    'GET memory/overview': ({ query }) => {
      const { profile, conversation } = z.object({ profile: Profile, conversation: z.string().min(1) }).parse(query)
      return ding().memoryView(conversation, profile)
    },
    'GET memory/jobs': () => runtime.dingtalk?.jobsSummary() ?? { queued: 0, running: 0, failed: 0, blocked: 0 },
    'POST memory/projections/:id/retry': async ({ params, body }) => {
      const { profile, conversation } = z.object({ profile: Profile, conversation: z.string().min(1) }).parse(await body())
      return ding().retryProjection(conversation, profile, params.id)
    },
    'POST memory/jobs/:id/retry': async ({ params, body }) => {
      const { profile } = z.object({ profile: Profile }).parse(await body())
      return ding().retry(params.id, profile)
    },
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.githubProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes | ReturnType<typeof imRoutes>, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1' && ctx.webServer.host !== '::1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime), im = imRoutes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator',
      auth: request => request.method === 'GET' &&
        (request.url.pathname === '/orchestrator/api/dingtalk/status' || request.url.pathname === '/orchestrator/api/state')
        ? 'anonymous' : 'required',
      handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      const protocol = ctx.webServer.protocol ?? 'http:'
      const port = ctx.webServer.port
      const source = port === undefined ? undefined : requestSource(req, port, protocol)
      if (!source) { json(res, 403, { error: 'Same-origin management request required' }); return }
      const { origin, serve } = source
      // Browsers omit Origin on same-origin GET. The authenticated read prefix can only dispatch GET handlers.
      const read = serve && req.method === 'POST' && url.pathname.startsWith('/orchestrator/api/read/')
      const method = read ? 'GET' : req.method ?? 'GET'
      if (read) url.pathname = url.pathname.replace('/orchestrator/api/read/', '/orchestrator/api/')
      try {
        await runtime.ready
        if (method === 'GET' && (url.pathname.startsWith(avatarPrefix) || url.pathname.startsWith(mediaPrefix))) {
          const isMedia = url.pathname.startsWith(mediaPrefix)
          const key = url.pathname.slice((isMedia ? mediaPrefix : avatarPrefix).length)
          const cancel = new AbortController()
          const close = () => cancel.abort()
          res.once('close', close)
          try {
            const image = await (isMedia ? runtime.dingtalk?.media(key, cancel.signal) : runtime.dingtalk?.avatar(key, cancel.signal))
            if (cancel.signal.aborted) return
            if (!image) { json(res, 404, { error: isMedia ? 'Media unavailable' : 'Avatar unavailable' }); return }
            res.writeHead(200, { 'content-type': image.type, 'content-length': image.body.length,
              'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' })
            res.end(image.body)
          } finally { res.off('close', close) }
          return
        }
        const parts = url.pathname.slice('/orchestrator/api/'.length).split('/')
        const canonical = parts[0] === 'im' && parts[1] === 'dingtalk'
        const route = match(im, method, parts) ?? match(table, method, canonical ? parts.slice(1) : parts)
        if (route && 'channel' in route.params && !canonical) throw new RouteError(404, 'Unknown channel')
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        const panel = (): PanelProof => {
          if (!origin || req.headers['sec-fetch-site'] !== 'same-origin') throw panelDenied()
          return { origin }
        }
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes), panel }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
