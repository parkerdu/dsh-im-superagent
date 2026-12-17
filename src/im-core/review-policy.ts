import type { BrainMemoryPort } from '../brain/memory-port.ts'

type Rule = Awaited<ReturnType<BrainMemoryPort['listRules']>>[number]
export interface ReviewScope {
  profile: string
  conversation?: string
  category: Rule['category']
  sender?: string
  senderId?: string
}

export function scopes(memory: BrainMemoryPort, context: ReviewScope) {
  const result = ['shared', memory.channel + ':default']
  if (context.conversation) result.push('conv:' + context.conversation)
  return result
}

function matches(check: string, rule: Rule, text: string, scope: ReviewScope) {
  const limit = /^(\d+)(行|字)$/.exec(check)
  if (limit) return (limit[2] === '行' ? text.split('\n').length : Array.from(text).length) <= Number(limit[1])
  const literal = /^(require|forbid):(.+)$/i.exec(check)
  if (literal) return text.includes(literal[2]!) === (literal[1]!.toLowerCase() === 'require')
  const duration = /^(\d+)(天|小时|分钟)$/.exec(check)
  if (duration) return [...text.matchAll(/(\d+)\s*(天|小时|分钟)/g)]
    .every(match => match[2] !== duration[2] || Number(match[1]) <= Number(duration[1]))
  const link = /https?:\/\//i.test(text)
  switch (check) {
    case '群内简洁校验': return text.split('\n').length <= 3
    case '显式@锚点': return [scope.sender, scope.senderId].some(name => name && text.includes('@' + name))
    case '行动项必填': return /下一步|行动项|将于|负责|跟进|next step|action item/i.test(text)
    case '时间节点明确': return /\d{1,2}(?:月|[./-])\d{1,2}|\d{1,2}[:：点时]\d{0,2}|今天|明天|周[一二三四五六日天]/.test(text)
    case '禁裸长链接':
    case '文字超链接校验': return !/https?:\/\//i.test(text.replace(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/gi, ''))
    case '禁内联图片': return !/!\s*\[/.test(text)
    case 'source_url':
      if (/(?:禁止|不得|不要|不能)[^，。\n]{0,8}(?:链接|URL)/i.test(rule.text)) return !link
      return !/(?:必须|务必|需要|附上|提供)[^，。\n]{0,8}(?:链接|URL)/i.test(rule.text) || link
    case 'required':
    case 'prohibition': {
      const phrase = check === 'required' ? /(?:必须|一律|must)\s*(?:包含|写明|说|使用|include)?[“「"']([^”」"']+)[”」"']/i
        : /(?:禁止|不得|不要|不能|never)\s*(?:包含|出现|说|使用|mention)?[“「"']([^”」"']+)[”」"']/i
      const word = phrase.exec(rule.text)?.[1]
      if (word) return text.includes(word) === (check === 'required')
      const forbidden = /(?:不要说|禁止使用|不得包含|不能出现)\s*([^，。；\s]+)/.exec(rule.text)?.[1]
      if (check === 'prohibition' && forbidden) return !text.includes(forbidden)
      return rule.checks.some(tag => tag !== 'required' && tag !== 'prohibition')
    }
    // A verification step needs an identifiable source, never just a model assertion.
    case 'verify': return !!(scope.senderId || scope.sender)
    default: return false
  }
}

/** Unsupported explicit checks require review. Disabled and unrelated cards cannot authorize or veto a reply. */
export function checkRules(rules: Rule[], scope: ReviewScope, text: string) {
  return rules.every(rule => !rule.enabled || rule.category !== scope.category ||
    rule.checks.every(check => matches(check, rule, text, scope)))
}
