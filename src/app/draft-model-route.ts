/** Unified routable-provider model selection and JSON parsing for IM drafting Sessions and memory extraction jobs. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'
import {
  initializeRoleModel,
  ModelRouteError,
  resolveRoleModel,
  selectRoutableModel as baseSelectRoutableModel,
  type ModelCandidate,
  type ModelCatalog,
} from './role-models.ts'

export { ModelRouteError, type ModelCandidate, type ModelCatalog }

/** Raised when a draft or memory model output is incomplete, oversized, or cannot be parsed as JSON. */
export class DraftModelError extends Error {
  constructor(readonly code: 'INVALID_JSON' | 'INCOMPLETE_RESPONSE' | 'RESPONSE_TOO_LARGE', message: string) {
    super(message)
    this.name = 'DraftModelError'
  }
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(text) as unknown } }
  catch { return { ok: false } }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Extract the first valid JSON value from a direct payload, Markdown fence, or balanced top-level JSON object without backtracking regexes. */
export function parseModelJson(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) throw new DraftModelError('INVALID_JSON', 'Draft model returned empty output')
  const direct = tryParseJson(trimmed)
  if (direct.ok) return direct.value

  let fence = trimmed.indexOf('```')
  while (fence !== -1) {
    const newline = trimmed.indexOf('\n', fence + 3)
    if (newline === -1) break
    const close = trimmed.indexOf('```', newline + 1)
    if (close === -1) break
    const parsed = tryParseJson(trimmed.slice(newline + 1, close).trim())
    if (parsed.ok && isJsonObject(parsed.value)) return parsed.value
    fence = trimmed.indexOf('```', close + 3)
  }

  let attempts = 0
  for (let start = trimmed.indexOf('{'); start !== -1 && attempts < 64; start = trimmed.indexOf('{', start + 1)) {
    let next = start + 1
    while (next < trimmed.length && /\s/.test(trimmed[next]!)) next++
    if (trimmed[next] !== '"' && trimmed[next] !== '}') continue
    attempts++
    let depth = 0, inString = false, escaped = false
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]!
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          const parsed = tryParseJson(trimmed.slice(start, i + 1))
          if (parsed.ok) return parsed.value
          break
        }
      }
    }
  }
  throw new DraftModelError('INVALID_JSON', 'Draft model output did not contain valid JSON')
}

/**
 * Pick a routable provider/model from `catalog`, preferring `preferred` (or `catalog.default`) when routable.
 * When falling back across providers, prioritizes `deepseek-account` so logged-in DeepSeek accounts work with zero API key setup.
 */
export function selectRoutableModel(catalog: ModelCatalog, preferred?: ModelCandidate | null): ModelCandidate {
  const groups = Array.isArray(catalog.groups)
    ? [...catalog.groups].sort((a, b) => Number(b.id === 'deepseek-account') - Number(a.id === 'deepseek-account'))
    : catalog.groups
  return baseSelectRoutableModel({ ...catalog, groups }, preferred)
}

export function toModelSelection(candidate: ModelCandidate): ModelSelection {
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(candidate.reasoningEffort ? { reasoningEffort: ReasoningEffortId(candidate.reasoningEffort) } : {}),
  }
}

/** Resolve a routable model candidate for isolated drafting and memory extraction calls (compatible with Item #28). */
export async function resolveDraftModel(ctx: Context, configured: RoleModel | null): Promise<ModelCandidate> {
  const catalog = await ctx.modelController.catalog()
  const routable = Array.isArray(catalog.routableProviders) ? catalog.routableProviders.filter(Boolean) : undefined
  if (!configured) return selectRoutableModel(catalog, catalog.default)
  if (routable && routable.length === 0) throw new ModelRouteError('No routable model provider available')
  try {
    const resolved = await resolveRoleModel(ctx, configured)
    return selectRoutableModel(catalog, resolved)
  } catch (error) {
    if (routable && !routable.includes(configured.provider)) return selectRoutableModel(catalog, configured)
    throw error
  }
}

/** Resolve a routable `ModelSelection` for IM drafting Sessions and memory extraction jobs. */
export async function resolveDraftModelRoute(ctx: Context, configured: RoleModel | null): Promise<ModelSelection> {
  return toModelSelection(await resolveDraftModel(ctx, configured))
}

/** Bind the resolved routable model onto an IM draft Session without mutating the global DSH default. */
export async function applyDraftModelRoute(ctx: Context, agent: Agent, configured: RoleModel | null): Promise<ModelSelection> {
  const selected = await resolveDraftModelRoute(ctx, configured)
  if (agent.model && typeof agent.model.select === 'function') {
    const current = agent.model.current?.()
    if (!current || current.provider !== selected.provider || current.model !== selected.model
      || current.reasoningEffort !== selected.reasoningEffort) {
      agent.model.select(selected)
    }
    return selected
  }
  await initializeRoleModel(ctx, agent, {
    provider: selected.provider,
    model: selected.model,
    ...(selected.reasoningEffort ? { reasoningEffort: String(selected.reasoningEffort) } : {}),
  })
  return selected
}
