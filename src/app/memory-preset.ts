import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'

export const name = 'dsh-superagent-memory-schedule'
export const inject = ['tools']

/** The preset owns this gate even while Runtime is restarting. An empty first step ends
 * the rc.4 Agent loop before a model request. Never interpret the editable reminder text. */
export function apply(ctx: Context) {
  ctx.tools.restrict({ allow: [] })
  ctx.on('agent/pre-step', async ({ step }) => step === 1
    ? { kind: 'enter' as const, messages: [] }
    : { kind: 'reject' as const }, { prepend: true })
}
