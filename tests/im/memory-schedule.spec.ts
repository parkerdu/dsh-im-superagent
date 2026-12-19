import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { KV } from '../../src/kv.ts'
import { waitUntil } from '../fixtures/async.ts'
import { scheduledHost } from '../fixtures/memory-schedule.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), 'native-schedule-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  return async () => {
    const host = await scheduledHost(directory)
    cleanup.push(host.close)
    return host
  }
}

it.each([true, false])('upgrades only the legacy six-hour timing once (already delivered: %s)', async delivered => {
  const start = workspace()
  const first = await start()
  const key = KV.runtime.memorySchedule
  const { id, sessionId } = first.runtime.store.get(key)!
  if (delivered) {
    await first.schedule.run({ id })
    await waitUntil(() => !!first.runtime.store.get(key)?.completed)
  }
  await first.schedule.edit({ id, action: 'update', patch: {
    timing: { kind: 'every', every_seconds: 21600 }, active: delivered, title: '自定义标题',
  } })
  // Reproduce the binding persisted by the previous release.
  const { completed } = first.runtime.store.get(key)!
  first.runtime.store.set(key, { id, sessionId, completed })
  await first.close()

  const upgraded = await start()
  await waitUntil(() => !!upgraded.runtime.store.get(key)?.dailyDefaultChecked)
  const [task] = await upgraded.schedule.catalog()
  expect(task).toMatchObject({ id, title: '自定义标题', kind: 'daily', time: '03:00:00.000',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, status: delivered ? 'active' : 'paused',
    target: { kind: delivered ? 'session' : 'new_once', sessionId } })
  expect(task!.lastDelivery?.messageId).toBe(completed)
  expect(upgraded.runtime.store.get(key)?.completed).toBe(completed)
  expect(upgraded.runtime.dingtalk.memories.steward().runs).toBe(0)
  expect(upgraded.model).not.toHaveBeenCalled()
  await upgraded.close()
  const again = await start()
  expect(await again.schedule.catalog()).toEqual([task])
  await again.close()
})

it.each([7200, 21600])('preserves a user interval of %i seconds across restart', async seconds => {
  const start = workspace()
  const first = await start()
  const key = KV.runtime.memorySchedule
  const { id, sessionId } = first.runtime.store.get(key)!
  // A custom legacy interval, or a deliberate return to six hours on a new installation.
  if (seconds !== 21600) first.runtime.store.set(key, { id, sessionId })
  await first.schedule.edit({ id, action: 'update', patch: { timing: { kind: 'every', every_seconds: seconds } } })
  const original = await first.schedule.catalog()
  await first.close()
  const next = await start()
  await waitUntil(() => !!next.runtime.store.get(key)?.dailyDefaultChecked)
  expect(await next.schedule.catalog()).toEqual(original)
  expect(next.model).not.toHaveBeenCalled()
})

it('lets the native due scan catch up once after an offline interval, with no automatic resurrection after delete', async () => {
  const start = workspace()
  const initial = await start()
  const [task] = await initial.schedule.catalog()
  const { id, scheduledAt } = task!
  await initial.runtime.dingtalk.memories.remember({ text: '先讲结论' })
  await initial.runtime.dingtalk.memories.remember({ text: '结论先行' })
  // Model a crash between Schedule.create and the first local binding write.
  initial.runtime.store.delete(KV.runtime.memorySchedule)
  await initial.close()
  const recovered = await start()
  expect(await recovered.schedule.catalog()).toMatchObject([{ id }])
  await recovered.close()
  const wall = Date.now
  const offset = Date.parse(scheduledAt) + 7 * 3600_000 - wall()
  vi.spyOn(Date, 'now').mockImplementation(() => wall() + offset)
  const due = await start()
  const memory = due.runtime.dingtalk.memories
  await waitUntil(() => memory.steward().runs === 1)
  expect(memory.listEntries().map(entry => entry.text)).toEqual(['结论先行'])
  expect(memory.readTopic('archive').content).toContain('先讲结论')
  const tomorrow = new Date(scheduledAt)
  tomorrow.setDate(tomorrow.getDate() + 1)
  expect(await due.schedule.catalog()).toMatchObject([{ id, target: { kind: 'session' },
    scheduledAt: tomorrow.toISOString() }])
  expect(due.flush).toHaveBeenCalledTimes(1)
  expect(due.model).not.toHaveBeenCalled()
  const target = task!.target
  if (target.kind !== 'new_once') throw new Error('Expected one reserved Session')
  vi.spyOn(Date, 'now').mockImplementation(() => wall() + offset + 61_000)
  await due.schedule.edit({ id, action: 'update', patch: { prompt: '不应执行的任意文本' } })
  expect(await due.schedule.run({ id })).toMatchObject({
    target: { kind: 'session', sessionId: target.sessionId }, lastDelivery: { targetSessionId: target.sessionId },
  })
  await waitUntil(() => memory.steward().runs === 2)
  expect(due.model).not.toHaveBeenCalled()
  await due.schedule.edit({ id, action: 'delete' })
  await due.close()
  expect(await (await start()).schedule.catalog()).toEqual([])
})

it('ignores unacknowledged inbox writes and drains a successful pass before stopping', async () => {
  const host = await workspace()()
  const [task] = await host.schedule.catalog()
  const id = task!.id
  const memory = host.runtime.dingtalk.memories
  host.flush.mockResolvedValueOnce(false)
  await expect(host.schedule.run({ id })).rejects.toThrow('did not acknowledge')
  expect(memory.steward().runs).toBe(0)
  await host.schedule.run({ id })
  await waitUntil(() => memory.steward().runs + memory.steward().running > 0)
  await host.runtime.stop()
  expect(memory.steward()).toMatchObject({ runs: 1, running: 0 })
  expect(host.model).not.toHaveBeenCalled()
})
