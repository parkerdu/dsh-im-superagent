import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = process.env.DSH_HOME
  ? createRequire(join(dirname(process.env.DSH_HOME), 'runtime-host', 'package.json'))
  : createRequire(import.meta.url)
const { LlmRuntime } = await import(require.resolve('@deepseek-ai/dsh-llm'))
const allowed = new WeakSet()
const probe = Symbol.for('dsh-im-superagent.probe-model')
const expected = 'ORBITAL'
const messages = Object.freeze([Object.freeze({ role: 'user', content: Object.freeze([
  Object.freeze({ type: 'text', text: 'Reply with exactly the single word ORBITAL.' }),
]) })])
const knownFailures = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'NO_ADAPTER', 'ABORTED', 'EMPTY_RESPONSE'])

// Installed as the entire LLM service for the dedicated profile. Both stream()
// and a prepared agent call enter streamWithRegistration before any dispatch.
export default class ProbeOnlyLlm extends LlmRuntime {
  streamWithRegistration(options, prepared) {
    if (!allowed.delete(options)) throw new Error('The dedicated DSH host allows only its fixed synthetic model probe.')
    return super.streamWithRegistration(options, prepared)
  }

  [probe](selection) {
    return runProbe(this, selection)
  }
}

// DSH may load the profile plugin under a different module URL from the launcher.
export const hasProbeGate = llm => typeof llm?.[probe] === 'function'
export const probeModel = (llm, selection) => typeof llm?.[probe] === 'function' ? llm[probe](selection) : runProbe(llm, selection)

// The Unix socket supplies no inputs. Build the only permitted request here.
async function runProbe(llm, selection) {
  const { provider, model } = selection
  const options = Object.freeze({ provider, model, signal: AbortSignal.timeout(40_000), maxTokens: 512, messages })
  let text = ''
  allowed.add(options)
  try {
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (text.length > 1024) return 'unexpected_output'
      if (chunk.type === 'finish') {
        if (chunk.reason.kind === 'stop') return text.trim() === expected ? 'matched' : 'unexpected_output'
        const failure = chunk.reason.failure
        if (knownFailures.has(failure?.code)) return failure.code
        const status = failure?.status
        if ([400, 401, 403, 404, 429, 500, 502, 503, 504].includes(status)) return `http_${status}`
        return chunk.reason.kind === 'aborted' ? 'ABORTED' : 'model_error'
      }
    }
    return 'incomplete'
  } catch {
    return 'model_error'
  } finally {
    allowed.delete(options)
  }
}
