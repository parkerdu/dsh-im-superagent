import { noteName, type Workspace } from './snapshots.ts'

/** Only receives a detached set of named background documents. No path or ledger capability. */
export async function organize(notes: Workspace['notes']) {
  const result: Workspace['notes'] = {}
  for (const [key, text] of Object.entries(notes)) {
    const name = noteName.parse(key)
    result[name] = text.replace(/\r\n?/g, '\n').trimEnd() + '\n'
  }
  const links = noteName.options.filter(name => name !== 'MEMORY.md' && result[name]).map(name => '- ' + name)
  const index = (result['MEMORY.md'] ?? '').split('<!-- steward:index -->')[0]!.trimEnd()
  result['MEMORY.md'] = [index, '<!-- steward:index -->', ...links].filter(Boolean).join('\n') + '\n'
  return result
}
