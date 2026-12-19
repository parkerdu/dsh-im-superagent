import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { historySchema } from '../../channels/dingtalk/history.ts'
import type { Dws } from '../../channels/dingtalk/dws.ts'
import type { DraftRunRequest } from '../../brain/draft-runner-port.ts'
import type { RegisterTool } from './tool.ts'

// Keep the model-facing schema an object. The command-specific union is
// checked again at the guard and immediately before invoking the CLI.
const parameters = z.strictObject({
  command: z.enum(historySchema.options.map(option => option.shape.command.value)),
  conversationId: z.string().optional(), messageId: z.string().optional(), query: z.string().optional(),
  time: z.string().optional(), limit: z.number().int().min(1).max(30).optional(), index: z.number().int().min(0).max(7).optional(),
})

export type HistoryReader = Dws['readHistory']

/** Only the active draft may request history. The caller never gets a CLI handle or file path. */
export function registerHistory(register: RegisterTool, agent: Agent, read: HistoryReader,
  current: () => (DraftRunRequest & { remainingImages: number }) | undefined) {
  register('dws_read', '只读查询钉钉会话和消息。command 选择完整命令名，参数单独填写；conversationId 默认本会话。time 使用上海时间 YYYY-MM-DD HH:mm:ss。查看历史图片用消息 ID 和从 0 起的图片序号 index。禁止外发及修改。',
    parameters, async (args, signal) => {
      const input = historySchema.parse(args)
      const active = current()
      if (!active?.scope) return { error: 'inactive_draft' }
      if (input.command === 'dws chat message download-media') {
        if (active.remainingImages <= 0) return { error: 'image_limit' }
        active.remainingImages--
      }
      try {
        const result = await read(active.scope, input, signal)
        signal.throwIfAborted()
        if (current() !== active) return { error: 'inactive_draft' }
        if (!result.bitmap) return result
        const attachments = agent.ctx.get('attachments')
        if (!attachments) return { error: 'history_image_unavailable' }
        const image = await attachments.saveImage({ data: result.bitmap.body, mediaType: result.bitmap.type })
        return current() === active ? { image } : { error: 'inactive_draft' }
      } catch {
        signal.throwIfAborted()
        return { error: 'history_read_failed' }
      }
    })
}
