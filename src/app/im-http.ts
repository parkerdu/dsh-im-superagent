import { z } from 'zod'
import { ImError } from '../im-core/errors.ts'
import type { PanelProof } from '../im-core/approval.ts'
import { groupPlan } from '../im-core/group-create-fsm.ts'
import { category, ruleInput } from '../brain/memory/rules-store.ts'
import { noteName, scopeSchema } from '../brain/memory/snapshots.ts'
import { pickLocal } from './local-picker.ts'
import type { HttpHost } from './http.ts'

const profile = z.string().min(1).max(512)
const revision = z.number().int().nonnegative()
const scoped = z.object({ scope: scopeSchema, baseRevision: revision })
const edit = z.object({ profile, revision, baseRevision: revision.optional() })
const feedback = z.string().trim().min(1).max(4000)
const ref = z.object({ sourcePath: z.string().min(1).max(4096), enabled: z.boolean().optional() }).strict()
type Input = {
  params: { id: string; channel?: string }
  query: Record<string, string>
  panel: () => PanelProof
  body: (maxBytes?: number) => Promise<unknown>
}
export function imRoutes(host: HttpHost) {
  const service = () => {
    if (!host.dingtalk) throw new ImError(404, 'missing')
    return host.dingtalk
  }
  const memory = () => service().memories
  const scopeOf = (query: Input['query']) => scopeSchema.parse(query.scope ?? 'shared')
  const routes = {
    'GET im/status': () => ({
      channels: [{ channelId: 'dingtalk', ...service().status() }],
      mode: service().releases.mode(), activeReleases: service().releases.list().length,
      brain: service().brain.health(), steward: memory().steward(),
    }),
    'POST im/mode': async ({ body, panel }) => {
      const { mode } = z.object({ mode: z.enum(['normal','drill']) }).strict().parse(await body())
      if (mode === 'normal') service().checkPanel(panel())
      return service().releases.setMode(mode)
    },
    'POST im/emergency-stop': () => service().releases.stop(),
    'GET im/:channel/settings': () => ({ mode: service().releases.mode(), releases: service().releases.list(), blocked: service().blocked(), ...service().filters() }),
    'PATCH im/:channel/settings': async ({ body }) => {
      const data = z.object({ filterEnterpriseBots: z.boolean().optional(), filterServiceAccounts: z.boolean().optional() }).strict().parse(await body())
      return service().filters(data.filterEnterpriseBots, data.filterServiceAccounts)
    },
    'GET im/:channel/replies': () => ({ items: service().replies() }),
    'POST im/:channel/conversations/:id/auto-release': async ({ body, params, panel }) => {
      const data = z.object({ profile, enabled: z.boolean(), confirmed: z.boolean().default(false) }).strict().parse(await body())
      return service().releases.set(data.profile, params.id, data.enabled, data.confirmed, data.enabled ? panel() : undefined)
    },
    'POST im/:channel/conversations/:id/block': async ({ body, params }) => {
      const data = z.object({ profile, blocked: z.boolean() }).strict().parse(await body())
      return service().block(data.profile, params.id, data.blocked)
    },
    'POST im/:channel/drafts/:id/correct': async ({ params, body }) => {
      const data = edit.extend({ correctionFeedback: feedback }).strict().parse(await body())
      return service().revise(params.id, data.profile, data.revision, data.correctionFeedback, false, data.baseRevision)
    },
    'POST im/:channel/drafts/:id/clue': async ({ params, body }) => {
      const data = edit.extend({ ownerClue: feedback }).strict().parse(await body())
      return service().revise(params.id, data.profile, data.revision, data.ownerClue, true)
    },
    'GET im/:channel/groups/pending': () => ({ items: service().groups.pending() }),
    'POST im/:channel/groups/approval': async ({ body, panel }) => service().groups.prepare(groupPlan.parse(await body()), panel()),
    'POST im/:channel/groups/:id/create': async ({ params, body, panel }) =>
      service().groups.create(params.id, z.object({ grant: z.string() }).strict().parse(await body()).grant, panel()),
    'POST im/:channel/groups/:id/resume': ({ params, panel }) => service().groups.resume(params.id, panel()),
    'GET im/:channel/skills': () => {
      const items = memory().skills.list()
      const preview = memory().skills.preview(items)
      return { items, preview, approxTokens: preview.approxTokens }
    },
    'POST im/:channel/skills/pick-local': async ({ body }) => {
      const { kind } = z.object({ kind: z.enum(['file','directory']).default('file') }).strict().parse(await body(1024))
      const path = await (host.pickLocalSkill ?? pickLocal)(kind)
      return path ? memory().skills.pick(path) : { cancelled: true }
    },
    'POST im/:channel/skills': async ({ body }) => memory().skills.save(ref.parse(await body())),
    'PATCH im/:channel/skills/:id': async ({ params, body }) => memory().skills.save(ref.partial().parse(await body()), params.id),
    'DELETE im/:channel/skills/:id': ({ params }) => memory().skills.remove(params.id),
    'GET memory/rules': ({ query }) => {
      const scope = scopeOf(query)
      const { revision, rules } = memory().state(scope)
      return { scope, revision, rules }
    },
    'POST memory/rules': async ({ body }) => {
      const { scope, baseRevision, ...input } = ruleInput.extend(scoped.shape).strict().parse(await body())
      return memory().rule(scope, baseRevision, input)
    },
    'PATCH memory/rules/:id': async ({ params, body }) => {
      const { scope, baseRevision, ...input } = ruleInput.extend(scoped.shape).strict().parse(await body())
      return memory().rule(scope, baseRevision, input, params.id)
    },
    'DELETE memory/rules/:id': async ({ params, body }) => {
      const { scope, baseRevision } = scoped.strict().parse(await body())
      return memory().deleteRule(scope, baseRevision, params.id)
    },
    'GET memory/notes': ({ query }) => {
      const scope = scopeOf(query)
      const { revision, notes } = memory().state(scope)
      return { scope, revision, notes, files: noteName.options }
    },
    'PUT memory/notes/:id': async ({ params, body }) => {
      const { scope, baseRevision, content } = scoped.extend({ content: z.string().max(48000) }).strict().parse(await body())
      return memory().note(scope, baseRevision, noteName.parse(params.id), content)
    },
    'POST memory/corrections': async ({ body }) =>
      memory().submitCorrection(scoped.extend({ draftId: z.string().default(''), feedback, category: category.optional() }).strict().parse(await body())),
    'POST memory/organize': async ({ body }) => {
      const { scope, baseRevision } = scoped.strict().parse(await body())
      return memory().organize(scope, baseRevision)
    },
    'GET memory/preview-injection': ({ query }) => memory().previewInjection(scopeOf(query), z.enum(['dm','group']).optional().parse(query.kind)),
    'GET memory/snapshots': async ({ query }) => {
      const scope = scopeOf(query)
      return { scope, revision: memory().state(scope).revision, items: await memory().listSnapshots(scope) }
    },
    'POST memory/rollback': async ({ body }) => {
      const { scope, snapshotId, baseRevision } = scoped.extend({ snapshotId: z.string().uuid() }).strict().parse(await body())
      return memory().rollback(scope, snapshotId, baseRevision)
    },
  } satisfies Record<string, (input: Input) => unknown>
  return routes
}
export type ImResponses = { [K in keyof ReturnType<typeof imRoutes>]: Awaited<ReturnType<ReturnType<typeof imRoutes>[K]>> }
