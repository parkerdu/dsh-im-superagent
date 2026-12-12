import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultMemoryRoot, Memory, type Generate, type MemoryInput } from '../src/dingtalk/memory.ts'
import { Store } from '../src/app/store.ts'
import { DingTalk } from '../src/dingtalk/service.ts'
import { account, dm, event, fixture, group, historical, MockDws } from './fixtures/dingtalk.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), 'dingtalk-memory-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const baseInput: MemoryInput = { kind: 'observation', account: 'corp:me', conversation: group.id, sourceAt: Date.parse('2026-06-01'),
  peerInfo: { id: 'D-alice', name: 'Alice', kind: 'group' }, participants: ['D-alice'], conversationContext: [],
  sourceId: 'message-1', revision: 1 }
const generated = (...entries: { file: 'people' | 'notes' | 'memory'; key: string; text: string }[]) => ({ entries })
const signal = () => new AbortController().signal

it('archives backlog, catch-up and both live streams while holding all DingTalk model jobs', async () => {
  const dir = directory()
  const path = join(dir, 'memory')
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  cleanup.push(() => store.close())
  const dws = new MockDws()
  const now = Date.now()
  const generate = vi.fn<Generate>(async () => { throw new Error('Model job ran') })
  const create = (modelJobs?: boolean) => new DingTalk(store.db, work => store.atomic(work), dws, generate, path,
    () => now, 20, undefined, undefined, true, undefined, 50, modelJobs)
  const before = create()
  before.ingest(account, historical('backlog', now - 1))
  await before.stop()
  store.db.exec("UPDATE dt_job SET state='running'")

  dws.catchUp.mockImplementation(async (_account, _targets, _from, _until, _signal, emit) => {
    emit(historical('catch-up', now))
  })
  const guarded = create(false)
  cleanup.push(() => guarded.stop())
  guarded.start()
  await vi.waitFor(() => expect(guarded.status()).toMatchObject({ connectionState: 'connected', historyIncomplete: false }))
  dws.listeners.get('all-direct')!.receive(event('live-direct', { at: now }))
  dws.listeners.get('at-me')!.receive(event('live-group', { target: group, at: now }))
  await guarded.idle()

  expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM dt_message').get()?.count)).toBe(4)
  expect(Number(store.db.prepare("SELECT COUNT(*) AS count FROM dt_job WHERE state='queued'").get()?.count)).toBe(4)
  expect(Number(store.db.prepare("SELECT COUNT(*) AS count FROM dt_draft WHERE state='generating'").get()?.count)).toBe(4)
  expect(generate).not.toHaveBeenCalled()
  expect(existsSync(path)).toBe(false)
})

it('uses the requested default and creates the overridden root with all three scoped Markdown projections', async () => {
  expect(defaultMemoryRoot()).toBe(join(homedir(), '.dsh', 'data', 'dsh-im-superagent', 'memory'))
  const path = join(directory(), 'nested', 'custom')
  const generate: Generate = async kind => kind === 'correction' ? generated({ file: 'memory', key: 'tone', text: 'Prefer brevity' })
    : generated({ file: 'people', key: 'role', text: 'Works on shipping' }, { file: 'notes', key: 'delivery', text: 'Private shipment' })
  const memory = new Memory(path, generate)
  cleanup.push(() => memory.close())
  expect(memory.root).toBe(realpathSync(path))
  await memory.apply('observation-id', baseInput, signal())
  await memory.apply('correction-id', { ...baseInput, kind: 'correction', sourceId: 'feedback-1', revision: 2 }, signal())
  const view = memory.snapshot(baseInput)
  expect(view).toMatchObject({ version: 2, sourceIds: ['feedback-1', 'message-1'] })
  expect(view.memoryMd).toContain('Prefer brevity')
  expect(view.peopleMd).toContain('Works on shipping')
  expect(view.notes[0]?.content).toContain('"message-1"')
  expect(view.notes[0]?.path).toBe('notes/corp%3Ame/group-1/2026-06-01.md')
  expect(readFileSync(join(path, view.notes[0]!.path), 'utf8')).toContain('revision 1')
  expect(readFileSync(join(path, 'memory.md'), 'utf8')).toContain('revision 2')
  expect(readFileSync(join(path, 'people.md'), 'utf8')).toContain('"corp:me" / "group-1" / "D-alice"')
  expect(memory.snapshot({ ...baseInput, conversation: 'unrelated-group' })).toMatchObject({ version: 0, peopleMd: '', memoryMd: '', notes: [] })
  expect(memory.snapshot({ ...baseInput, account: 'corp:another-user' })).toMatchObject({ version: 0, peopleMd: '', memoryMd: '', notes: [] })
  expect(memory.snapshot({ ...baseInput, participants: ['D-other'] }).peopleMd).toBe('')
  expect(memory.snapshot(baseInput, 1)).toMatchObject({ memoryMd: '', peopleMd: '', notes: [], sourceIds: [] })
  await expect(memory.apply('correction-id', baseInput, signal())).resolves.toBe(2)
})

it('serializes extraction and commit, runs corrections before queued observations, and protects human revisions from late observations', async () => {
  let active = 0, peak = 0
  const calls: string[] = []
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const f = await fixture(async (kind, data) => {
    if (kind === 'draft') return { text: 'Review' }
    const input = data as MemoryInput
    active++
    peak = Math.max(active, peak)
    calls.push(`${kind}:${input.sourceId}`)
    try {
      if (input.sourceId === 'busy') { entered.resolve(); await gate.promise }
      if (kind === 'correction') return generated({ file: 'people', key: 'salutation', text: 'Use the preferred title' })
      if (kind === 'edited') return generated({ file: 'memory', key: 'tone', text: 'Edited tone' })
      return generated({ file: 'people', key: 'salutation', text: 'Inferred salutation' })
    } finally { active-- }
  })
  cleanup.push(async () => { gate.resolve(); await f.close() })
  f.ingest('first')
  await f.service.idle()
  const original = f.draft()
  f.advance(100)
  f.ingest('busy', { target: group })
  await entered.promise
  f.advance(100)
  f.ingest('later')
  f.ingest('edited', { target: group })
  await vi.waitFor(() => expect(f.service.messages(group.id, account.profile).drafts.some(draft => draft.state === 'pending_review')).toBe(true))
  const edited = f.draft(group.id)
  await f.send(edited.id, { profile: account.profile, revision: edited.revision, text: 'Different reply' })
  f.service.correct(original.id, account.profile, original.revision, 'Prefer the title')
  expect(f.service.jobsSummary()).toMatchObject({ running: 1, queued: 4 })
  gate.resolve()
  await f.service.idle()
  expect(peak).toBe(1)
  expect(calls).toEqual(['observation:first', 'observation:busy', 'correction:first', 'edited:edited', 'observation:later', 'observation:edited'])
  const view = f.service.memoryView(dm.id, account.profile)
  expect(view.peopleMd).toContain('Use the preferred title')
  expect(view.peopleMd).not.toContain('Inferred salutation')
  expect(view.memoryMd).not.toContain('Edited tone')
  expect(f.service.memoryView(group.id, account.profile).memoryMd).toContain('Edited tone')
})

it('isolates an invalid proposal, continues the queue, and retries only the failed job', async () => {
  let failures = 0
  const f = await fixture(async (kind, data) => {
    if (kind === 'draft') return { text: 'Review' }
    const input = data as MemoryInput
    if (input.sourceId === 'bad' && failures++ === 0) return { entries: [{ file: '../escape', key: 'x', text: 'Bad' }] }
    return generated({ file: 'notes', key: 'memo', text: input.sourceId })
  })
  cleanup.push(f.close)
  f.ingest('bad')
  f.ingest('good')
  await f.service.idle()
  let view = f.service.memoryView(dm.id, account.profile)
  expect(view.notes[0]?.content).toContain('good')
  expect(view.jobs.map(job => job.state).sort()).toEqual(['committed', 'failed'])
  const failed = view.jobs.find(job => job.state === 'failed')!
  f.service.retry(failed.id, account.profile)
  await f.service.idle()
  view = f.service.memoryView(dm.id, account.profile)
  expect(view.notes[0]?.content).toContain('bad')
  expect(view.jobs.every(job => job.state === 'committed')).toBe(true)
  expect(() => f.service.retry(failed.id, account.profile)).toThrow('conflict')
  expect(() => f.service.memoryView('../escape', account.profile)).toThrow('missing')
})

it('recovers a durable prepared projection and never publishes a partially written version through snapshots', async () => {
  const path = directory()
  const memory = new Memory(path, async () => generated({ file: 'people', key: 'status', text: 'First version' }))
  await memory.apply('first', baseInput, signal())
  memory.close()
  const ledger = new DatabaseSync(join(path, '.ledger.sqlite'))
  try {
    const entry = JSON.parse(String(ledger.prepare('SELECT value FROM entry').get()?.value))
    const entry2 = { ...entry, version: 2, text: 'Recovered version', source: 'interrupted' }
    ledger.prepare('INSERT INTO journal VALUES (1, ?)').run(JSON.stringify({
      id: 'interrupted', account: baseInput.account, conversation: baseInput.conversation, version: 2, entries: [entry2],
    }))
  } finally { ledger.close() }
  const reopened = new Memory(path, async () => generated())
  cleanup.push(() => reopened.close())
  expect(reopened.snapshot(baseInput)).toMatchObject({ version: 1, peopleMd: expect.stringContaining('First version') })
  await expect(reopened.apply('interrupted', baseInput, signal())).resolves.toBe(2)
  expect(reopened.snapshot(baseInput)).toMatchObject({ version: 2, peopleMd: expect.stringContaining('Recovered version') })
  expect(readFileSync(join(path, 'people.md'), 'utf8')).toContain('Recovered version')
})

it('uses a canonical filesystem lock across two processes with independent handles to the same root', async () => {
  const path = directory()
  const real = join(path, 'real')
  const alias = join(path, 'alias')
  mkdirSync(real)
  symlinkSync(real, alias, 'dir')
  const log = join(path, 'writers')
  writeFileSync(log, '')
  const source = `
import { appendFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import { Memory } from ${JSON.stringify(new URL('../src/dingtalk/memory.ts', import.meta.url).href)}
const [root, id, log, input] = process.argv.slice(1)
const memory = new Memory(root, async () => {
  appendFileSync(log, id + ' start\\n')
  await setTimeout(180)
  appendFileSync(log, id + ' end\\n')
  return { entries: [{ file: 'people', key: id, text: 'Scoped ' + id }] }
})
try { await memory.apply(id, JSON.parse(input), new AbortController().signal) }
finally { memory.close() }
`
  const run = (root: string, id: string) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', source, root, id, log, JSON.stringify(baseInput)],
      { cwd: path, stdio: ['ignore', 'ignore', 'pipe'] })
    let error = ''
    child.stderr.on('data', chunk => { error += String(chunk) })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(error)))
  })
  await Promise.all([run(real, 'one'), run(alias, 'two')])
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(expect.arrayContaining(['one start', 'one end', 'two start', 'two end']))
  expect(readFileSync(log, 'utf8').trim()).toMatch(/^(one|two) start\n\1 end\n(one|two) start\n\2 end$/)
  const memory = new Memory(alias, async () => generated())
  cleanup.push(() => memory.close())
  expect(memory.snapshot(baseInput).peopleMd).toContain('Scoped one')
  expect(memory.snapshot(baseInput).peopleMd).toContain('Scoped two')
})

it('preserves an edited delivery when the subsequent learning request fails', async () => {
  const f = await fixture(async kind => {
    if (kind === 'draft') return { text: 'Initial text' }
    if (kind === 'edited') throw new Error('mock provider unavailable')
    return generated()
  })
  cleanup.push(f.close)
  f.ingest('edit-source')
  await f.service.idle()
  const draft = f.draft()
  await expect(f.send(draft.id, { profile: account.profile, revision: draft.revision, text: 'Edited text' }))
    .resolves.toEqual({ state: 'sent' })
  await f.service.idle()
  expect(f.service.messages(dm.id, account.profile).messages).toContainEqual(expect.objectContaining({
    own: true, edited: true, text: 'Edited text',
  }))
  expect(f.service.memoryView(dm.id, account.profile).jobs).toContainEqual(expect.objectContaining({ kind: 'edited', state: 'failed' }))
  expect(f.dws.send).toHaveBeenCalledTimes(1)
})

it('writes source-scoped correction and before-to-after edit fallback Markdown for empty model entries and supplies it to later drafts', async () => {
  const feedback = 'AI拟稿：不要用这种开场'
  const corrections: string[] = []
  const drafts: { source: { id: string }; memory: ReturnType<Memory['snapshot']>; correctionFeedback?: string }[] = []
  const f = await fixture(async (kind, value) => {
    if (kind === 'correction') corrections.push((value as MemoryInput).correctionFeedback!)
    if (kind !== 'draft') return { entries: [] }
    drafts.push(value as typeof drafts[number])
    return { text: 'Use the original template.' }
  })
  cleanup.push(f.close)
  f.ingest('corrected')
  await f.service.idle()
  const correction = f.draft()
  f.service.correct(correction.id, account.profile, correction.revision, feedback)
  await f.service.idle()
  expect(corrections).toEqual([feedback])
  expect(readFileSync(join(f.memory, 'memory.md'), 'utf8')).toContain(feedback)
  expect(f.service.memoryView(dm.id, account.profile).memoryMd).toContain(feedback)
  expect(drafts.filter(item => item.source.id === 'corrected').at(-1)).toMatchObject({
    correctionFeedback: feedback, memory: { memoryMd: expect.stringContaining(feedback), sourceIds: ['corrected'] },
  })
  f.advance(1000)
  f.ingest('edited')
  await f.service.idle()
  const edited = f.draft()
  await expect(f.send(edited.id, { profile: account.profile, revision: edited.revision, text: 'The review is on Friday.' })).resolves.toEqual({ state: 'sent' })
  await f.service.idle()
  const note = f.service.memoryView(dm.id, account.profile).notes[0]!
  const markdown = readFileSync(join(f.memory, note.path), 'utf8')
  expect(markdown).toContain('Original draft:\n> Use the original template.')
  expect(markdown).toContain("Operator's edited reply:\n> The review is on Friday.")
  f.advance(1000)
  f.ingest('later')
  f.ingest('other-chat', { target: group })
  await f.service.idle()
  expect(drafts.find(item => item.source.id === 'later')?.memory).toMatchObject({
    memoryMd: expect.stringContaining(feedback), sourceIds: ['corrected', 'edited'],
    notes: [expect.objectContaining({ content: expect.stringContaining('The review is on Friday.') })],
  })
  expect(drafts.find(item => item.source.id === 'other-chat')?.memory).toMatchObject({ memoryMd: '', notes: [], sourceIds: [] })
})

it('recovers foreign people.md independently, commits the next memory correction, and retries files without losing revisions', async () => {
  let correctionCalls = 0
  const f = await fixture(async (kind, value) => {
    if (kind === 'draft') return { text: 'Mock review' }
    if (kind === 'correction') {
      correctionCalls++
      const input = value as MemoryInput
      return generated({ file: 'memory', key: 'tone', text: input.correctionFeedback! })
    }
    return generated({ file: 'people', key: 'person', text: 'Original people fact' })
  })
  cleanup.push(f.close)
  f.ingest('original')
  await f.service.idle()
  const ledger = new DatabaseSync(join(f.memory, '.ledger.sqlite'))
  const first = JSON.parse(String(ledger.prepare('SELECT value FROM entry').get()?.value))
  ledger.prepare('INSERT INTO journal VALUES (1, ?)').run(JSON.stringify({
    id: 'prepared-people', version: 2, account: account.profile, conversation: dm.id,
    entries: [{ ...first, version: 2, text: 'Recovered people fact', source: 'older' }],
  }))
  ledger.close()
  const path = join(f.memory, 'people.md')
  writeFileSync(path, 'Operator file. Preserve it.')
  const draft = f.draft()
  f.service.correct(draft.id, account.profile, draft.revision, 'First scoped correction.')
  await f.service.idle()
  expect(correctionCalls).toBe(1)
  expect(readFileSync(path, 'utf8')).toBe('Operator file. Preserve it.')
  const view = f.service.memoryView(dm.id, account.profile)
  expect(view).toMatchObject({
    projections: [{ id: 'prepared-people', path: 'people.md', error: 'foreign' }],
    jobs: expect.arrayContaining([expect.objectContaining({ kind: 'correction', state: 'committed' })]),
    peopleMd: expect.stringContaining('Original people fact'),
    memoryMd: expect.stringContaining('First scoped correction.'),
  })
  const revised = f.draft()
  f.service.correct(revised.id, account.profile, revised.revision, 'Keep the newer correction.')
  await f.service.idle()
  expect(correctionCalls).toBe(2)
  expect(readFileSync(join(f.memory, 'memory.md'), 'utf8')).toContain('Keep the newer correction.')
  rmSync(path)
  await expect(f.service.retryProjection(dm.id, account.profile, 'prepared-people')).resolves.toEqual({ retried: true })
  expect(f.service.memoryView(dm.id, account.profile)).toMatchObject({ projections: [],
    peopleMd: expect.stringContaining('Recovered people fact'), memoryMd: expect.stringContaining('Keep the newer correction.') })
  expect(readFileSync(path, 'utf8')).toContain('Recovered people fact')
  expect(correctionCalls).toBe(2)
})

it('treats a filtered correction as a source-specific fallback and retries an invalid correction without committing an empty job', async () => {
  let failed = false
  const f = await fixture(async (kind) => {
    if (kind === 'draft') return { text: 'Mock review' }
    if (kind === 'correction' && !failed) { failed = true; return { entries: 'invalid' } }
    return { entries: [] }
  })
  cleanup.push(f.close)
  f.ingest('retry-correction')
  await f.service.idle()
  const draft = f.draft()
  const corrected = f.service.correct(draft.id, account.profile, draft.revision, 'Raw operator feedback.')
  await f.service.idle()
  expect(f.service.memoryView(dm.id, account.profile)).toMatchObject({ memoryMd: '', jobs: expect.arrayContaining([
    expect.objectContaining({ id: corrected.jobId, state: 'failed' }),
  ]) })
  f.service.retry(corrected.jobId!, account.profile)
  await f.service.idle()
  expect(f.service.memoryView(dm.id, account.profile)).toMatchObject({ memoryMd: expect.stringContaining('Raw operator feedback.'),
    sourceIds: ['retry-correction'] })
  const path = directory()
  const memory = new Memory(path, async () => generated({ file: 'people', key: 'outside', text: 'Filtered entry' }))
  cleanup.push(() => memory.close())
  await memory.apply('filtered', { ...baseInput, kind: 'correction', participants: [], correctionFeedback: 'Scope-safe fallback.' }, signal())
  expect(memory.snapshot({ ...baseInput, participants: [] })).toMatchObject({
    memoryMd: expect.stringContaining('Scope-safe fallback.'), sourceIds: [baseInput.sourceId], peopleMd: '',
  })
})

it('replays a multi-file journal across ledger handles without rolling back a newer healthy-file revision', async () => {
  const path = directory()
  const input = { ...baseInput, kind: 'correction' as const, correctionFeedback: 'mock' }
  const earlier = new Memory(path, async () => generated(
    { file: 'people', key: 'identity', text: 'Earlier fact' }, { file: 'memory', key: 'style', text: 'Earlier preference' }))
  cleanup.push(() => earlier.close())
  const people = join(path, 'people.md')
  writeFileSync(people, 'Unmanaged file')
  await expect(earlier.apply('earlier', input, signal())).rejects.toThrow()
  expect(earlier.projections(input)).toEqual([{ id: 'earlier', path: 'people.md', error: 'foreign' }])
  expect(earlier.snapshot(input).version).toBe(0)
  const later = new Memory(path, async () => generated({ file: 'memory', key: 'style', text: 'Later preference' }))
  cleanup.push(() => later.close())
  await expect(later.apply('later', { ...input, sourceId: 'later-source' }, signal())).resolves.toBe(2)
  expect(earlier.snapshot(input)).toMatchObject({ version: 2, peopleMd: '', memoryMd: expect.stringContaining('Later preference') })
  expect(readFileSync(join(path, 'memory.md'), 'utf8')).toContain('Later preference')
  rmSync(people)
  await earlier.recover(signal())
  expect(later.snapshot(input)).toMatchObject({ version: 3, peopleMd: expect.stringContaining('Earlier fact'),
    memoryMd: expect.stringContaining('Later preference'), sourceIds: ['later-source', input.sourceId] })
  expect(readFileSync(join(path, 'memory.md'), 'utf8')).not.toContain('Earlier preference')
  expect(readFileSync(people, 'utf8')).toContain('Earlier fact')
  expect(later.projections(input)).toEqual([])
})
