import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { ScheduleService } from '@deepseek-ai/dsh-schedule'
import { key } from '../core/ids.ts'
import type { BrainMemoryPort } from '../brain/memory-port.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

const preset = 'dsh-superagent-memory'
const binding = KV.runtime.memorySchedule

/** rc.4 Schedule delivers to Sessions only. Consume its durable acknowledgements,
 * including delivery during a restart, without parsing prompts or waking a model. */
export class MemoryMaintainer {
  private subscription?: Fiber & PromiseLike<Fiber>
  private pending = Promise.resolve()

  constructor(private readonly ctx: Context, private readonly store: Store, private readonly stateDir: string,
    private readonly memory: Pick<BrainMemoryPort, 'organize'>, private readonly signal: AbortSignal) {}

  async start() {
    this.subscription ??= this.ctx.inject(['schedule'], async child => {
      const schedule = child.schedule
      try {
        await this.register(schedule)
      } catch {
        if (!this.signal.aborted) child.logger.warn('dsh-superagent: could not register memory schedule')
        return
      }
      const changed = () => {
        this.pending = this.pending.then(() => this.consume(schedule)).catch(() => {
          if (!this.signal.aborted) child.logger.warn('dsh-superagent: could not process memory schedule receipt')
        })
      }
      child.on('schedule/changed', changed)
      changed()
      await this.pending
    })
    await this.subscription
  }

  private async register(schedule: ScheduleService) {
    // A saved binding also respects edits, pause and deliberate deletion on restart.
    if (this.store.get(binding)) return
    const cwd = join(this.stateDir, 'memory-schedule')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    // DSH generates the id. Recover a creation committed just before a crash, even if
    // the first delivery already converted new_once into a plain session target.
    const prompt = `仅触发本地 im_memory 去重、合并并归档。无需回复，禁止外发。[${preset}/${key(cwd)}]`
    const existing = (await schedule.catalog()).find(task => task.target.kind === 'new_once'
      ? task.target.create.agentPreset === preset && task.target.create.cwd === cwd
      : task.target.kind === 'session' && task.prompt === prompt && task.lastDelivery?.targetSessionId === task.target.sessionId)
    const task = existing ?? await schedule.create({
      title: '记忆定期整理', prompt, timing: { kind: 'every', every_seconds: 6 * 3600 },
      target: { kind: 'new_once', create: { cwd, agentPreset: preset } },
    }, undefined, this.signal)
    if (task.target.kind === 'new') throw new Error('Unexpected memory schedule target')
    this.store.set(binding, { id: task.id, sessionId: task.target.sessionId })
  }

  private async consume(schedule: ScheduleService) {
    if (this.signal.aborted) return
    const saved = this.store.get(binding)
    if (!saved) return
    const task = await schedule.view({ id: saved.id })
    if (this.signal.aborted || 'code' in task || task.target.kind !== 'session' || task.target.sessionId !== saved.sessionId) return
    const receipt = task.lastDelivery
    if (!receipt || receipt.targetSessionId !== saved.sessionId || receipt.messageId === saved.completed) return
    await this.memory.organize()
    this.store.set(binding, { ...saved, completed: receipt.messageId })
  }

  async stop() {
    await this.subscription?.dispose()
    await this.pending
  }
}
