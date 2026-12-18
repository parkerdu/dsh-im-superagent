/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

export type ModelCatalog = Awaited<ReturnType<Context['modelController']['catalog']>>

export interface ModelCandidate {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Raised when no routable provider or model is available in the host catalog. */
export class ModelRouteError extends Error {
  readonly code = 'NO_ROUTABLE_MODEL' as const
  constructor(message: string) {
    super(message)
    this.name = 'ModelRouteError'
  }
}

/** Pick a routable provider/model from `catalog`, preferring `preferred` (or `catalog.default`) and matching by model id before falling back to the first routable model. */
export function selectRoutableModel(catalog: ModelCatalog, preferred?: ModelCandidate | null): ModelCandidate {
  const candidate = preferred ?? catalog.default
  if (!Array.isArray(catalog.routableProviders)) {
    if (!candidate?.provider || !candidate?.model) throw new ModelRouteError('No model selected')
    return {
      provider: candidate.provider,
      model: candidate.model,
      ...(candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
    }
  }
  const routable = new Set(catalog.routableProviders.filter(Boolean))
  if (routable.size === 0) throw new ModelRouteError('No routable model provider available')
  if (candidate?.provider && candidate?.model && routable.has(candidate.provider)) {
    return {
      provider: candidate.provider,
      model: candidate.model,
      ...(candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
    }
  }
  const groups = (catalog.groups ?? []).filter(group => routable.has(group.id) && Array.isArray(group.models) && group.models.length > 0)
  const pickEffort = (model: ModelCatalog['groups'][number]['models'][number]) => {
    const requested = candidate?.reasoningEffort
    return requested && model.reasoning?.efforts.some(effort => effort.id === requested) ? requested : undefined
  }
  if (candidate?.model) {
    for (const group of groups) {
      const matched = group.models.find(item => item.id === candidate.model)
      if (matched) {
        const effort = pickEffort(matched)
        return { provider: group.id, model: matched.id, ...(effort ? { reasoningEffort: effort } : {}) }
      }
    }
  }
  const firstGroup = groups[0]
  const firstModel = firstGroup?.models[0]
  if (firstGroup && firstModel) {
    const effort = pickEffort(firstModel)
    return { provider: firstGroup.id, model: firstModel.id, ...(effort ? { reasoningEffort: effort } : {}) }
  }
  throw new ModelRouteError('No routable model available in catalog')
}

function toSelection(candidate: ModelCandidate): ModelSelection {
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(candidate.reasoningEffort ? { reasoningEffort: ReasoningEffortId(candidate.reasoningEffort) } : {}),
  }
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const controller = typeof ctx.get === 'function' ? ctx.get('modelController') : undefined
  let selected: ModelSelection | undefined
  if (model) {
    selected = await resolveRoleModel(ctx, model)
    if (controller) {
      const catalog = await controller.catalog().catch(() => undefined)
      if (catalog && Array.isArray(catalog.routableProviders) && catalog.routableProviders.length > 0
        && !catalog.routableProviders.includes(selected.provider)) {
        try { selected = toSelection(selectRoutableModel(catalog, selected)) }
        catch { /* Keep resolved selection when catalog groups are unavailable. */ }
      }
    }
  } else if (controller) {
    const catalog = await controller.catalog().catch(() => undefined)
    if (catalog && Array.isArray(catalog.routableProviders) && catalog.routableProviders.length > 0
      && !catalog.routableProviders.includes(catalog.default.provider)) {
      try { selected = toSelection(selectRoutableModel(catalog, catalog.default)) }
      catch { return }
    }
  }
  if (!selected) return
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
