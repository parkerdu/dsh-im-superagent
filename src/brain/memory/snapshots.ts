import { randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import { category, type RuleCard } from './rules-store.ts'

export const scopeSchema = z.string().regex(/^(?:shared|[a-z][a-z0-9-]*:[^\x00-\x1f]{1,512})$/)
export const noteName = z.enum(['MEMORY.md','style.md','knowledge.md','people.md','channels.md','examples.md','work-log.md','group-prompt.md'])
export type NoteName = z.infer<typeof noteName>
export interface Workspace { revision: number; rules: RuleCard[]; notes: Partial<Record<NoteName, string>> }
export const empty = (): Workspace => ({ revision: 0, rules: [], notes: {} })
export interface Snapshot {
  id: string; scope: string; revision: number; actor: string; summary: string; time: number
}
export function snapshot(scope: string, previous: Workspace, next: Workspace, actor: string, summary: string) {
  scopeSchema.parse(scope)
  next.revision = previous.revision + 1
  const meta: Snapshot = { id: randomUUID(), scope, revision: next.revision, actor, summary, time: Date.now() }
  // Isolate the index from M0 memory.md, including on case-insensitive filesystems.
  const prefix = 'memory-workspace/' + (scope === 'shared' ? '' : 'scopes/' + createHash('sha256').update(scope).digest('hex') + '/')
  const files: Record<string, string> = {}
  for (const kind of category.options) {
    const select = (state: Workspace) => state.rules.filter(rule => rule.category === kind)
    const rules = select(next)
    if (JSON.stringify(select(previous)) === JSON.stringify(rules)) continue
    files[prefix + 'notes/rules/' + kind + '.md'] = rules.map(rule =>
      '## ' + rule.title + '\n\n' + rule.text + '\n\n' + JSON.stringify({ id: rule.id, checks: rule.checks, enabled: rule.enabled })).join('\n\n')
  }
  for (const name of noteName.options) {
    if (next.notes[name] !== previous.notes[name]) files[prefix + (name === 'MEMORY.md' ? '' : 'notes/') + name] = next.notes[name] ?? ''
  }
  files['memory-workspace/.snapshots/' + meta.id + '.md'] = JSON.stringify({ meta, next })
  return { meta, next, files }
}
