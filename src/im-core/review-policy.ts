export interface ReviewScope {
  profile: string
  conversation?: string
  category: 'proactive-dm' | 'dm-reply' | 'group'
  sender?: string
  senderId?: string
}

function checkGuardLine(guard: string, text: string): boolean {
  const clean = guard.trim()
  if (!clean) return true

  const literal = /^(require|forbid):(.+)$/i.exec(clean)
  if (literal) return text.includes(literal[2]!.trim()) === (literal[1]!.toLowerCase() === 'require')

  const limit = /(?:不得超过|不能超过|禁止超过|不超过|最多|至多|<=)\s*(\d+)\s*(行|字)/i.exec(clean)
  if (limit) {
    const max = Number(limit[1])
    const actual = limit[2] === '行' ? text.split('\n').length : Array.from(text).length
    if (actual > max) return false
  }

  const duration = /(?:不得超过|不能超过|不超过|最多)\s*(\d+)\s*(天|小时|分钟)/i.exec(clean)
  if (duration) {
    const ok = [...text.matchAll(/(\d+)\s*(天|小时|分钟)/g)]
      .every(match => match[2] !== duration[2] || Number(match[1]) <= Number(duration[1]))
    if (!ok) return false
  }

  if (/(?:禁止|不得|不要|不能|绝不|严禁)[^，。\n]{0,12}(?:链接|URL|外链)/i.test(clean)
    && !/(?:未核实|未经核实|未确认|编造)/.test(clean)) {
    if (/https?:\/\//i.test(text)) return false
  }

  const quoted = [...clean.matchAll(/[“「"']([^”」"'\n]{1,64})[”」"']/g)].map(match => match[1]!)
  if (quoted.length && /(?:禁止|不得|不要|不能|绝不|严禁|never|forbid|must not)/i.test(clean)) {
    if (quoted.some(phrase => text.includes(phrase))) return false
  }

  const unquoted = /(?:不要说|禁止说|绝不说|禁止使用|不得包含|不能出现|禁止提及)\s*([^，。；、\s“「"']+)/.exec(clean)?.[1]
  if (unquoted && text.includes(unquoted)) return false

  return true
}

/** Deterministic hard-guard enforcement against SOUL.md Never rules. */
export function checkHardGuards(guards: readonly string[], _scope: ReviewScope, text: string): boolean {
  return guards.every(guard => checkGuardLine(guard, text))
}
