import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const category = z.enum(['proactive-dm', 'dm-reply', 'group'])
export const ruleInput = z.object({
  category: category.optional(), title: z.string().trim().min(1).max(120).optional(),
  text: z.string().trim().min(1).max(4000).optional(), enabled: z.boolean().optional(),
  checks: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
}).strict()
export type RuleInput = z.infer<typeof ruleInput>
export interface RuleCard {
  id: string; scope: string; category: z.infer<typeof category>; title: string
  text: string; enabled: boolean; checks: string[]
}
/** A missing snapshot, stale revision or unknown rule prevents this mutation. */
export class MemoryConflict extends Error {}
export function saveRule(cards: RuleCard[], scope: string, input: RuleInput, id?: string) {
  const change = ruleInput.parse(input)
  const old = cards.find(card => card.id === id)
  if (id && !old) throw new MemoryConflict('missing_rule')
  const text = z.string().min(1).parse(change.text ?? old?.text)
  const checks = new Set(change.checks ?? (old?.text === text ? old.checks : []))
  if (/必须|每次|一律|always|must/i.test(text)) checks.add('required')
  if (/禁止|不得|不要|不能|never/i.test(text)) checks.add('prohibition')
  if (/链接|来源|URL/i.test(text)) checks.add('source_url')
  if (/核验|先查|确认|核对|verify/i.test(text)) checks.add('verify')
  for (const limit of text.matchAll(/\d+\s*(?:行|字|天|小时|分钟)/g)) checks.add(limit[0].replace(/\s/g, ''))
  const group = change.category ?? old?.category ?? 'dm-reply'
  // Conservatively fork rewrites. A supplied tag cannot prove that a reworded requirement is stronger.
  const fork = old && (old.category !== group || old.checks.some(check => !checks.has(check)) ||
    old.text !== text)
  const rule: RuleCard = { id: !fork && old ? old.id : randomUUID(), scope, category: group,
    text, title: change.title ?? (!fork && old ? old.title : text.slice(0, 34)),
    enabled: change.enabled ?? old?.enabled ?? true, checks: [...checks].sort() }
  if (old && !fork) cards.splice(cards.indexOf(old), 1, rule)
  else cards.push(rule)
  return rule
}
