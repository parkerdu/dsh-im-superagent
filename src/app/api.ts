/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'

import type { ChatPage, Conversation, DingTalkStatus, Draft, ManualInput, MemoryView, RevisionInput, SendInput, SendResult } from '../dingtalk/types.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET dingtalk/status': { response: DingTalkStatus }
  'POST dingtalk/status/refresh': { response: DingTalkStatus }
  'GET dingtalk/pending': { response: { count: number } }
  'GET dingtalk/conversations': { query?: { q?: string }; response: { profile: string; items: Conversation[] } }
  'POST dingtalk/conversations/refresh': { body: { profile: string }; response: { count: number } }
  'GET dingtalk/conversations/:id/messages': { query: { profile: string; before?: number }; response: ChatPage }
  'POST dingtalk/conversations/:id/messages/refresh': { body: { profile: string; onlyIfEmpty?: boolean }; response: { count: number } }
  'POST dingtalk/conversations/:id/mark': { body: { profile: string; pinned?: boolean; read?: boolean }; response: { updated: true } }
  'POST dingtalk/panel/unlock': { body: { secret: string }; response: { proof: string } }
  'POST dingtalk/conversations/:id/approval': { body: ManualInput; response: { grant: string } }
  'POST dingtalk/drafts/:id/approval': { body: SendInput; response: { grant: string } }
  'POST dingtalk/conversations/:id/send': { body: ManualInput & { grant: string }; response: SendResult }
  'POST dingtalk/drafts/:id/send': { body: SendInput & { grant: string }; response: SendResult }
  'POST dingtalk/drafts/:id/correct': { body: RevisionInput & { correctionFeedback: string }; response: Draft }
  'POST dingtalk/drafts/:id/dismiss': { body: RevisionInput; response: { revision: number; expiresAt: number } }
  'POST dingtalk/drafts/:id/restore': { body: RevisionInput; response: Draft }
  'POST dingtalk/drafts/:id/regenerate': { body: RevisionInput; response: Draft }
  'GET memory/overview': { query: { profile: string; conversation: string }; response: MemoryView }
  'GET memory/jobs': { response: { queued: number; running: number; failed: number; blocked: number } }
  'POST memory/projections/:id/retry': { body: { profile: string; conversation: string }; response: { retried: true } }
  'POST memory/jobs/:id/retry': { body: { profile: string }; response: { retried: true } }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
