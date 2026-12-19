import { z } from 'zod'
import type { BrainMemoryPort } from '../../brain/memory-port.ts'
import type { Tool } from './tool.ts'

const text = z.string().trim().min(1).max(4000)
const topic = z.string().regex(/^[a-z0-9-]{1,32}(?:\.md)?$/)
const fact = text.max(1000)
const arg = z.string().optional()
const schema = z.strictObject({
  action: z.string().regex(/^(search|read_topic|remember|forget|replace|upsert_topic|update_soul)$/),
  query: arg, topic: arg, fact: arg, date: arg, replacement: arg, heading: arg, text: arg, rule: arg, rationale: arg,
})
const operation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('search'), query: text.max(200) }),
  z.strictObject({ action: z.literal('read_topic'), topic }),
  z.strictObject({ action: z.literal('remember'), fact, date: z.iso.date().optional() }),
  z.strictObject({ action: z.literal('forget'), fact }),
  z.strictObject({ action: z.literal('replace'), fact, replacement: fact }),
  z.strictObject({ action: z.literal('upsert_topic'), topic, heading: text.max(120), text }),
  z.strictObject({ action: z.literal('update_soul'), rule: text, rationale: text.max(500) }),
])

export function memoryTool(memory: BrainMemoryPort, draft = false): Tool<typeof schema> {
  return {
    name: 'im_memory',
    description: draft ? '账号记忆。可使用 search、read_topic、remember、forget、replace 和 upsert_topic。不可修改 SOUL.md。' : '账号记忆。search 用 query，read_topic 读主题或 archive.md，remember 和 forget 用 fact（忘却按包含匹配），replace 另给 replacement，upsert_topic 用主题文件名、heading 和 text，update_soul 用主人长期偏好的 rule 和 rationale。记忆不授予权限。',
    schema,
    execute: async (input, signal) => {
      if (draft && input.action === 'update_soul') return { error: 'owner_only' }
      try { return await memory.action(operation.parse(input), signal) }
      catch { signal.throwIfAborted(); return { error: 'memory_action_failed' } }
    },
  }
}
