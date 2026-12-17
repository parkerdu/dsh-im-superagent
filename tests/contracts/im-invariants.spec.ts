import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { PanelApproval, sha256 } from '../../src/dingtalk/approval.ts'
import { Memory, ProjectionBlocked, type MemoryInput } from '../../src/dingtalk/memory.ts'

it('rejects altered bindings, other sessions and every replay, including the 30s expiry boundary', () => {
  let now = 0, seed = 41
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  const secret = randomBytes(32).toString('hex')
  const authority = new PanelApproval(() => now, sha256(secret))
  const origin = 'http://127.0.0.1:3082'
  const login = () => authority.session({ origin, ...authority.unlock(origin, secret) })
  const first = login(), second = login()
  const denied = { status: 403, code: 'approval_invalid' }
  for (let index = 0; index < 32; index++) {
    const binding = sha256(`message-${index}-${next()}`)
    const { grant } = authority.issue(first, binding)
    const consume = () => authority.consume(first, grant, binding)
    now += next() % 30_000
    expect(() => authority.consume(second, grant, binding)).toThrowError(expect.objectContaining(denied))
    expect(() => authority.consume(first, grant, sha256(binding))).toThrowError(expect.objectContaining(denied))
    consume()
    expect(consume).toThrowError(expect.objectContaining(denied))
  }
  const { grant } = authority.issue(first, 'expires')
  now += 30_000
  expect(() => authority.consume(first, grant, 'expires')).toThrowError(expect.objectContaining(denied))
})

const input: MemoryInput = { account: 'test', conversation: 'room', participants: ['peer'], kind: 'observation',
  peerInfo: { id: 'peer', name: 'Peer', kind: 'dm' }, conversationContext: [], sourceId: 'external', sourceAt: 123, revision: 1 }
const writer = `
import { Memory } from ${JSON.stringify(new URL('../../src/dingtalk/memory.ts', import.meta.url).href)}
import { closeSync, openSync, unlinkSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
const [root, sentinel, jobs, input] = process.argv.slice(1)
const memory = new Memory(root, async (_, { sourceId }) => {
  // An overlapping extraction would fail atomically, independently of the ledger lock.
  const fd = openSync(sentinel, 'wx')
  try {
    await wait(15)
    return { entries: [{ file: 'people', key: sourceId, text: 'saved-' + sourceId }] }
  } finally { closeSync(fd); unlinkSync(sentinel) }
})
try {
  for (const id of JSON.parse(jobs)) {
    await memory.apply(id, { ...JSON.parse(input), sourceId: id }, new AbortController().signal)
  }
} finally { memory.close() }
`

it('serializes independent writers under path aliases and commits the union of overlapping job sets exactly once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-writers-'))
  try {
    const real = join(root, 'memory'), alias = join(root, 'alias')
    new Memory(real, async () => { throw new Error('unexpected extraction') }).close()
    symlinkSync(real, alias, 'dir')
    const jobs = ['shared', 'one', 'two', 'three', 'four']
    const run = (dir: string, ids: string[]) => promisify(execFile)(process.execPath, [
      '--experimental-strip-types', '--input-type=module', '-e', writer, dir, join(root, 'active'), JSON.stringify(ids), JSON.stringify(input),
    ], { cwd: root, timeout: 8000 })
    const results = await Promise.allSettled([run(real, jobs.slice(0, 3)), run(alias, [...jobs.slice(3), 'shared'])])
    for (const result of results) if (result.status === 'rejected') throw result.reason
    const memory = new Memory(real, async () => { throw new Error('duplicate job was regenerated') })
    try {
      expect(jobs.map(id => memory.version(id)).sort()).toEqual([1, 2, 3, 4, 5])
      expect(memory.snapshot(input).sourceIds.sort()).toEqual([...jobs].sort())
      const projection = readFileSync(join(real, 'people.md'), 'utf8')
      for (const id of jobs) expect(projection.split('saved-' + id)).toHaveLength(2)
      await expect(memory.apply('shared', input, new AbortController().signal)).resolves.toBe(memory.version('shared'))
    } finally { memory.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 10_000)

it('leaves foreign bytes intact through rejection, reopen and recovery, with no phantom commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-foreign-'))
  const path = join(root, 'people.md'), bytes = Buffer.from('external\r\n\0保留\n')
  const open = () => new Memory(root, async () => ({ entries: [{ file: 'people', key: 'role', text: 'attempt' }] }))
  try {
    writeFileSync(path, bytes)
    const first = open()
    try {
      await expect(first.apply('blocked', input, new AbortController().signal)).rejects.toBeInstanceOf(ProjectionBlocked)
      expect(readFileSync(path)).toEqual(bytes)
    } finally { first.close() }
    const reopened = open()
    try {
      await reopened.recover(new AbortController().signal)
      expect(reopened.projections(input)).toEqual([{ id: 'blocked', path: 'people.md', error: 'foreign' }])
      expect(reopened.snapshot(input)).toMatchObject({ version: 0, peopleMd: '' })
      expect(readFileSync(path)).toEqual(bytes)
    } finally { reopened.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
