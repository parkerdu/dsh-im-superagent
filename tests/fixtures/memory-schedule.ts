import { join } from 'node:path'
import { vi, type Mock } from 'vitest'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import Storage from '@deepseek-ai/dsh-storage'
import * as domain from '@deepseek-ai/dsh-storage-domain'
import * as json from '@deepseek-ai/dsh-storage-json'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import * as preset from '../../src/app/memory-preset.ts'
import { startRuntime } from './host.ts'
import { KV } from '../../src/kv.ts'
import { waitUntil } from './async.ts'

/** Real rc.4 Schedule, storage and dispatch. Substitute only the embedding's agent and flush boundary. */
export async function scheduledHost(directory: string) {
  const host = await startRuntime(undefined, undefined, directory)
  const { ctx, runtime } = host
  const flush = vi.fn(async () => true)
  const model: Mock<() => void> = vi.fn()
  const restrict = vi.fn(() => () => {})
  Object.assign(host.agents, { withoutInitiator: (run: () => unknown) => run() })
  const saved = runtime.store.get(KV.runtime.memorySchedule)
  Object.assign(ctx.sessionPersistence, {
    stat: async (id: string) => saved?.completed && saved.sessionId === id ? { header: {} } : undefined,
  })
  Object.assign(ctx.workspaceRegistry, { archivedSessionIds: [], resolveByPath: async () => undefined })
  ctx.reflect.provide('sessions', { flush })
  ctx.reflect.provide('tools', { restrict })
  const key = {}
  const scope = createScope(ctx, key)
  await scope.ctx.plugin(preset)
  const configured = new WeakSet<object>()
  ctx.on('schedule/resolve-agent', async id => {
    const agent = ctx.agents.get(id)
    if (!agent) throw new SessionPersistenceNotFoundError(id)
    const stub = host.agents.get(id)!
    if (!configured.has(agent)) {
      configured.add(agent)
      bindScopeParent(agent, key)
      Object.assign(agent, { options: {} })
      let idle = Promise.resolve()
      stub.followup.mockImplementation(message => {
        idle = agentEvents(ctx, agent).waterfall('agent/pre-step', {
          turn: 1, step: 1, messages: [message], signal: new AbortController().signal,
          modelSelection: { provider: 'mock', model: 'mock' },
        }, async () => ({ kind: 'enter', messages: [message] })).then(decision => {
          if (decision.kind === 'enter' && decision.messages.length) model()
        })
      })
      Object.assign(agent, { whenIdle: () => idle })
    }
    return agent
  })
  await ctx.plugin(Storage)
  await ctx.plugin(json, { root: join(directory, 'schedule-test') })
  await ctx.plugin(domain, { backend: 'json' })
  const service = await ctx.plugin(ScheduleService, {})
  await waitUntil(() => !!runtime.store.get(KV.runtime.memorySchedule))
  const close = async () => {
    await runtime.stop()
    await service.dispose()
    await scope.dispose()
    await ctx.fiber.dispose()
  }
  let closing: Promise<void> | undefined
  return { runtime, schedule: ctx.schedule, restrict, model, flush, close: () => closing ??= close() }
}
