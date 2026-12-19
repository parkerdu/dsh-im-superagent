import { archive, archiveEntries, canonical, compactSoul, keyOf } from './maintainer.ts'
import { formatMemoryMd, parseMemoryMd, todayIso } from './memory-ops.ts'
import { appendSoulRule, extractHardGuards } from './soul-store.ts'
import { MemoryConflict, type AccountDraft, type AccountMemoryStore } from './store.ts'
import { normalizeTopicFile } from './topic-store.ts'
import { redactPaths } from './prompt-composer.ts'

export type MemoryAction =
  | { action: 'search'; query: string }
  | { action: 'read_topic'; topic: string }
  | { action: 'remember'; fact: string; date?: string }
  | { action: 'forget'; fact: string }
  | { action: 'replace'; fact: string; replacement: string }
  | { action: 'upsert_topic'; topic: string; heading: string; text: string }
  | { action: 'update_soul'; rule: string; rationale: string }

function clean(text: string) {
  const line = redactPaths(text).replace(/\s+/g, ' ').trim()
  if (!line || line.includes('\0')) throw new MemoryConflict('empty_memory')
  return line
}

function updateSoul(draft: AccountDraft, rule: string) {
  const next = clean(rule).replace(/^[-*]\s+/, '')
  const guards = new Set(extractHardGuards(draft.soul))
  const removed: string[] = []
  const lines = draft.soul.split('\n')
  if (/^#{1,2}\s+/.test(rule.trim()) && rule.includes('\n')) {
    const content = redactPaths(rule).replace(/\r\n?/g, '\n').trim() + '\n'
    const nextGuards = extractHardGuards(content)
    if (nextGuards.length !== guards.size || [...guards].some(item => !nextGuards.includes(item))) {
      throw new MemoryConflict('protected_guards')
    }
    const incoming = new Set(content.split('\n').map(canonical))
    archive(draft, lines.filter(line => line.trim() && !line.startsWith('#') && !incoming.has(canonical(line))))
    draft.soul = content
    compactSoul(draft)
    return
  }
  if (lines.some(line => canonical(line) === canonical(next))) return
  const kept = lines.filter(line => {
    if (!/^[-*]\s+/.test(line) || guards.has(line.slice(2).trim()) || keyOf(line) !== keyOf(next)) return true
    removed.push(line)
    return false
  })
  draft.soul = appendSoulRule(kept.join('\n'), next, false)
  archive(draft, removed)
}

function upsert(draft: AccountDraft, topic: string, heading: string, text: string) {
  const file = normalizeTopicFile(topic)
  if (file === 'archive.md') throw new MemoryConflict('read_only_archive')
  const title = '## ' + clean(heading)
  const lines = (draft.topics[file] ?? '').trimEnd().split(/\r?\n/)
  let at = lines.findIndex(line => line.trim() === title)
  if (at < 0) { lines.push('', title); at = lines.length - 1 }
  const bullet = '- ' + clean(text)
  let end = at + 1
  while (end < lines.length && !/^##\s+/.test(lines[end]!)) {
    if (canonical(lines[end]!) === canonical(bullet)) return
    end++
  }
  lines.splice(at + 1, 0, bullet)
  draft.topics[file] = lines.join('\n').trim() + '\n'
}

export async function memoryAction(store: AccountMemoryStore, input: MemoryAction, signal: AbortSignal) {
  signal.throwIfAborted()
  if (input.action === 'search') {
    const state = store.readAccount()
    const query = clean(input.query).toLowerCase()
    const matches: { file: string; text: string }[] = []
    for (const [file, content] of Object.entries({ 'MEMORY.md': state.memoryMd, ...state.topics })) {
      for (const line of content.split('\n')) {
        const safe = redactPaths(line).replace(/<!--.*?-->/g, '')
        const at = safe.toLowerCase().indexOf(query)
        if (at < 0) continue
        matches.push({ file, text: safe.slice(Math.max(0, at - 120), at + query.length + 160) })
        if (matches.length >= 30) return { matches }
      }
    }
    return { matches }
  }
  if (input.action === 'read_topic') {
    const file = normalizeTopicFile(input.topic)
    const content = store.readAccount().topics[file]
    if (content === undefined) throw new MemoryConflict('missing_topic')
    return { file, content: redactPaths(content) }
  }
  const summary = input.action === 'update_soul' ? clean(input.rationale) : input.action
  const { revision } = await store.commit('agent', undefined, summary, draft => {
    if (input.action === 'upsert_topic') return upsert(draft, input.topic, input.heading, input.text)
    if (input.action === 'update_soul') return updateSoul(draft, input.rule)
    const fact = clean(input.fact)
    let entries = parseMemoryMd(draft.memoryMd)
    if (input.action !== 'remember') {
      archiveEntries(draft, entries.filter(item => item.text.includes(fact)))
      entries = entries.filter(item => !item.text.includes(fact))
    }
    if (input.action !== 'forget') {
      const text = input.action === 'replace' ? clean(input.replacement) : fact
      const date = input.action === 'remember' && input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : todayIso()
      if (!entries.some(entry => entry.text === text)) entries.unshift({ id: '', text, date, source: 'manual' })
    }
    draft.memoryMd = formatMemoryMd(entries.sort((a, b) => b.date.localeCompare(a.date)))
  }, signal)
  return { revision }
}
