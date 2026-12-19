import { z } from 'zod'
import { ImError } from '../im-core/errors.ts'
import type { PanelProof } from '../im-core/approval.ts'
import { groupPlan } from '../im-core/group-create-fsm.ts'
import { pickLocal } from './local-picker.ts'
import type { HttpHost } from './http.ts'

const profile = z.string().min(1).max(512)
const revision = z.number().int().nonnegative()
const edit = z.object({ profile, revision, baseRevision: revision.optional() })
const feedback = z.string().trim().min(1).max(4000)
const ref = z.object({ sourcePath: z.string().min(1).max(4096), enabled: z.boolean().optional() }).strict()
const correctionAction = z.enum(['auto', 'once', 'memory', 'soul_proposal'])
const topicName = z.string().trim().min(1).max(40)
const entryText = z.string().trim().min(1).max(1000)
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

type Input = {
  params: { id?: string; topic?: string; channel?: string }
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
  const routes = {
    'GET im/status': () => ({
      channels: [{ channelId: 'dingtalk', ...service().status() }],
      mode: service().releases.mode(), activeReleases: service().releases.list().length,
      brain: service().brain.health(), steward: memory().steward(),
    }),
    'POST im/mode': async ({ body, panel }) => {
      const { mode } = z.object({ mode: z.enum(['normal', 'drill']) }).strict().parse(await body())
      if (mode === 'normal') service().checkPanel(panel())
      return service().releases.setMode(mode)
    },
    'POST im/emergency-stop': () => service().releases.stop(),
    'GET im/:channel/settings': () => ({
      mode: service().releases.mode(), ...service().releases.settings(), blocked: service().blocked(), ...service().filters(),
    }),
    'PATCH im/:channel/settings': async ({ body }) => {
      const data = z.object({ filterEnterpriseBots: z.boolean().optional(), filterServiceAccounts: z.boolean().optional() }).strict().parse(await body())
      return service().filters(data.filterEnterpriseBots, data.filterServiceAccounts)
    },
    'GET im/:channel/replies': () => ({ items: service().replies() }),
    'POST im/:channel/release-policy': async ({ body, panel }) => {
      const base = z.object({ profile, confirmed: z.boolean().default(false) })
      const { profile: account, confirmed, ...change } = z.union([
        base.extend({ globalEnabled: z.boolean() }).strict(),
        base.extend({ id: z.string().min(1).max(1024), rule: z.enum(['whitelist', 'blacklist', 'inherit']) }).strict(),
        base.extend({ resume: z.literal(true) }).strict(),
      ]).parse(await body())
      return service().releases.change(account, change, confirmed, panel())
    },
    'POST im/:channel/conversations/:id/auto-release': async ({ body, params, panel }) => {
      const data = z.object({ profile, enabled: z.boolean(), confirmed: z.boolean().default(false) }).strict().parse(await body())
      return service().releases.set(data.profile, params.id!, data.enabled, data.confirmed, data.enabled ? panel() : undefined)
    },
    'POST im/:channel/conversations/:id/block': async ({ body, params }) => {
      const data = z.object({ profile, blocked: z.boolean() }).strict().parse(await body())
      return service().block(data.profile, params.id!, data.blocked)
    },
    'POST im/:channel/drafts/:id/correct': async ({ params, body }) => {
      const data = edit.extend({
        correctionFeedback: feedback,
        action: correctionAction.optional(),
        topic: topicName.optional(),
        topicDetail: z.string().trim().max(4000).optional(),
      }).strict().parse(await body())
      return service().revise(params.id!, data.profile, data.revision, data.correctionFeedback, {
        action: data.action === 'auto' ? undefined : data.action,
        topic: data.topic,
        topicDetail: data.topicDetail,
        baseRevision: data.baseRevision,
      })
    },
    'POST im/:channel/drafts/:id/clue': async ({ params, body }) => {
      const data = edit.extend({ ownerClue: feedback }).strict().parse(await body())
      return service().revise(params.id!, data.profile, data.revision, data.ownerClue, { clueOnly: true })
    },
    'GET im/:channel/groups/pending': () => ({ items: service().groups.pending() }),
    'POST im/:channel/groups/approval': async ({ body, panel }) => service().groups.prepare(groupPlan.parse(await body()), panel()),
    'POST im/:channel/groups/:id/create': async ({ params, body, panel }) =>
      service().groups.create(params.id!, z.object({ grant: z.string() }).strict().parse(await body()).grant, panel()),
    'POST im/:channel/groups/:id/resume': ({ params, panel }) => service().groups.resume(params.id!, panel()),
    'GET im/:channel/skills': () => {
      const items = memory().skills.list()
      const preview = memory().skills.preview(items)
      return { items, preview, approxTokens: preview.approxTokens }
    },
    'POST im/:channel/skills/pick-local': async ({ body }) => {
      const { kind } = z.object({ kind: z.enum(['file', 'directory']).default('file') }).strict().parse(await body(1024))
      const path = await (host.pickLocalSkill ?? pickLocal)(kind)
      return path ? memory().skills.pick(path) : { cancelled: true }
    },
    'POST im/:channel/skills': async ({ body }) => memory().skills.save(ref.parse(await body())),
    'PATCH im/:channel/skills/:id': async ({ params, body }) => memory().skills.save(ref.partial().parse(await body()), params.id!),
    'DELETE im/:channel/skills/:id': ({ params }) => memory().skills.remove(params.id!),

    // Account-level Orca memory routes (SOUL.md + MEMORY.md + memory/<topic>.md)
    'GET memory/account': () => {
      const account = service().status().account
      return { ...memory().readAccount(), account: account ? { name: account.name, org: account.org, profile: account.profile } : null }
    },
    'GET memory/soul': () => ({ ...memory().readSoul(), proposals: memory().readAccount().proposals }),
    'PUT memory/soul': async ({ body }) => {
      const data = z.object({ raw: z.string().max(48_000), baseRevision: revision.optional() }).strict().parse(await body())
      return memory().saveSoul(data.raw, data.baseRevision)
    },
    'POST memory/soul/confirm': async ({ body }) => {
      const data = z.object({
        proposalId: z.string().uuid(),
        baseRevision: revision.optional(),
        after: z.string().max(48_000).optional(),
      }).strict().parse(await body())
      return memory().confirmSoulProposal(data.proposalId, data.baseRevision, data.after)
    },
    'GET memory/entries': ({ query }) => ({
      revision: memory().readAccount().revision,
      items: memory().listEntries(query.q),
    }),
    'POST memory/entries': async ({ body }) => {
      const data = z.object({
        text: entryText,
        date: dateStr.optional(),
        topic: topicName.optional(),
        baseRevision: revision.optional(),
      }).strict().parse(await body())
      return memory().remember({ text: data.text, date: data.date, topic: data.topic, source: 'manual' }, data.baseRevision)
    },
    'PATCH memory/entries/:id': async ({ params, body }) => {
      const data = z.object({
        text: entryText,
        topic: topicName.nullable().optional(),
        baseRevision: revision.optional(),
      }).strict().parse(await body())
      return memory().replaceEntry(params.id!, data.text, data.baseRevision, data.topic)
    },
    'DELETE memory/entries/:id': async ({ params, body }) => {
      const data = z.object({ baseRevision: revision.optional() }).strict().parse(await body())
      return memory().forgetEntry(params.id!, data.baseRevision)
    },
    'GET memory/topics': () => ({
      revision: memory().readAccount().revision,
      items: memory().listTopics(),
    }),
    'GET memory/topics/:topic': ({ params }) => memory().readTopic(params.topic!),
    'PUT memory/topics/:topic': async ({ params, body }) => {
      const data = z.object({ content: z.string().max(48_000), baseRevision: revision.optional() }).strict().parse(await body())
      return memory().writeTopic(params.topic!, data.content, data.baseRevision)
    },
    'DELETE memory/topics/:topic': async ({ params, body }) => {
      const data = z.object({ baseRevision: revision.optional() }).strict().parse(await body())
      return memory().deleteTopic(params.topic!, data.baseRevision)
    },
    'POST memory/organize': async ({ body }) => {
      const data = z.object({ baseRevision: revision.optional() }).strict().parse(await body())
      return memory().organize(data.baseRevision)
    },
    'GET memory/snapshots': () => ({
      revision: memory().readAccount().revision,
      items: memory().listSnapshots(),
    }),
    'POST memory/rollback': async ({ body }) => {
      const data = z.object({ snapshotId: z.string().uuid(), baseRevision: revision }).strict().parse(await body())
      return memory().rollback(data.snapshotId, data.baseRevision)
    },
    'POST memory/migrate': () => memory().migrate(),
    'POST memory/migrate/rollback': () => memory().rollbackMigration(),
    'GET memory/preview-injection': ({ query }) => memory().previewInjection({
      conversationTitle: query.conversationTitle,
      recentText: query.recentText,
    }),
  } satisfies Record<string, (input: Input) => unknown>
  return routes
}

export type ImResponses = { [K in keyof ReturnType<typeof imRoutes>]: Awaited<ReturnType<ReturnType<typeof imRoutes>[K]>> }
