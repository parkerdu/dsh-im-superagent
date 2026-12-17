import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'

// Expose private composition points only in this process. Neither lib/ nor the package API changes.
async function loadBundle() {
  const entry = new URL('../lib/index.js', import.meta.url).href
  const hook = registerHooks({
    load(url, context, next) {
      const loaded = next(url, context)
      if (url !== entry) return loaded
      return { ...loaded, source: loaded.source + '\nexport { Store, DingTalk, registerHttp }\n' }
    },
  })
  try { return await import(entry) } finally { hook.deregister() }
}

const account = { profile: 'synthetic', userId: 'me', name: 'Test', org: 'Fixture', selfOpenDingTalkId: 'D-me' }
class TestBridgeAdapter {
  receivers = new Map()
  deliveries = []
  async account() { return { account, loggedIn: true } }
  async directory() { return [] }
  async catchUp() { /* empty synthetic history */ }
  stream(_account, kind, signal, ready, receive) {
    this.receivers.set(kind, receive)
    const stopped = once(signal, 'abort')
    ready()
    return stopped
  }
  ingest(id) {
    this.receivers.get('all-direct')({
      type: 'user_im_message_receive_o2o_all', conversation_id: 'room', conversation_title: 'Test DM',
      message_id: id, sender: 'Peer', sender_open_dingtalk_id: 'D-peer', timestamp: Date.now(), content: 'Question ' + id,
    })
  }
  async send(_account, target, text, key) {
    this.deliveries.push({ id: target.id, text, key })
    return { state: 'delivered', id: 'synthetic-receipt' }
  }
}

async function exercise(origin, service, bridge, db, memoryDir) {
  async function request(path, status, body, headers = {}) {
    const response = await fetch(origin + '/orchestrator/api/' + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1', ...headers },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, status, path)
    return { value: await response.json(), cookie: response.headers.get('set-cookie') }
  }
  const browser = { origin, 'sec-fetch-site': 'same-origin' }
  const base = 'dingtalk/conversations/room/'
  const input = { profile: account.profile, text: 'Synthetic reply', clientMsgId: 'synthetic-client' }
  const send = (status, body, headers) => request(base + 'send', status, body, headers)
  await send(403, input, { 'x-orchestrator-request': '' })
  for (const headers of [{}, browser]) {
    assert.equal((await send(403, input, headers)).value.dingtalkCode, 'approval_required')
  }
  assert.equal(bridge.deliveries.length, 0)
  console.log('PASS HTTP 403 without same-origin headers or unlock')

  const unlocked = await request('dingtalk/panel/unlock', 200, { secret }, browser)
  assert.ok(unlocked.cookie?.includes('HttpOnly; SameSite=Strict') && unlocked.value.proof, 'invalid unlock response')
  const auth = { ...browser, cookie: unlocked.cookie.split(';')[0], 'x-dingtalk-panel-proof': unlocked.value.proof }
  const issue = async () => (await request(base + 'approval', 200, input, auth)).value.grant
  const approved = { ...input, grant: await issue() }
  assert.equal((await send(403, { ...approved, text: 'Altered' }, auth)).value.dingtalkCode, 'approval_invalid')
  assert.equal(bridge.deliveries.length, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dt_send').get().n, 0)
  assert.equal((await send(200, approved, auth)).value.state, 'sent')
  assert.equal((await send(403, approved, auth)).value.dingtalkCode, 'approval_invalid')
  assert.equal((await send(200, { ...input, grant: await issue() }, auth)).value.state, 'sent')
  assert.equal(bridge.deliveries.length, 1)
  assert.equal(bridge.deliveries[0].text, input.text)
  assert.equal(bridge.deliveries[0].id, 'room')
  assert.ok(bridge.deliveries[0].key, 'missing idempotency key')
  assert.deepEqual(db.prepare('SELECT key, state FROM dt_send').all().map(row => [row.key, row.state]),
    [[bridge.deliveries[0].key, 'sent']])
  console.log('PASS HTTP unlock, tamper 403, replay 403, one idempotent bridge delivery')

  const overview = async () => (await request('memory/overview?profile=synthetic&conversation=room', 200)).value
  const before = await overview()
  assert.deepEqual(before.sourceIds, ['two', 'one'])
  assert.deepEqual(before.jobs.map(job => [job.version, job.state]), [[2, 'committed'], [1, 'committed']])
  const people = join(memoryDir, 'people.md')
  const projected = readFileSync(people, 'utf8')
  for (const id of before.sourceIds) assert.ok(projected.includes('saved-' + id))
  const foreign = Buffer.from('operator file\r\n\0unchanged')
  writeFileSync(people, foreign)
  bridge.ingest('three')
  await service.idle()
  const after = await overview()
  assert.equal(after.version, 2)
  assert.equal(after.jobs[0].state, 'blocked')
  assert.deepEqual(after.projections, [{ id: after.jobs[0].id, path: 'people.md', error: 'foreign' }])
  assert.deepEqual(readFileSync(people), foreign)
  const ledger = new DatabaseSync(join(memoryDir, '.ledger.sqlite'), { readOnly: true })
  try {
    assert.deepEqual(ledger.prepare('SELECT version FROM job ORDER BY version').all().map(row => row.version), [1, 2])
    assert.equal(ledger.prepare('SELECT id FROM pending').get().id, after.jobs[0].id)
    for (const handle of [db, ledger]) assert.equal(handle.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  } finally { ledger.close() }
  console.log('PASS SQLite commits 1,2, blocked foreign projection, unchanged bytes and both quick_checks')
}

const secret = randomBytes(32).toString('hex')
const root = mkdtempSync(join(tmpdir(), 'im-e2e-'))
const server = createServer()
let service, store, unregister
try {
  // No DWS adapter is constructed. Also remove PATH access to any installed CLI.
  process.env.PATH = root
  const { Store, DingTalk, registerHttp } = await loadBundle()
  const stateDir = join(root, 'state'), memoryDir = join(root, 'memory')
  mkdirSync(stateDir)
  store = new Store(join(stateDir, 'orchestrator.sqlite'))
  const bridge = new TestBridgeAdapter()
  const errors = []
  const generate = async (kind, data) => kind === 'draft' ? { text: 'Synthetic draft' }
    : { entries: [{ file: 'people', key: data.sourceId, text: 'saved-' + data.sourceId }] }
  service = new DingTalk(store.db, action => store.atomic(action), bridge, generate, memoryDir, Date.now,
    1000, error => errors.push(error), undefined, true, createHash('sha256').update(secret).digest('hex'))
  service.start()
  for (let i = 0; i < 200 && service.status().historyIncomplete !== false; i++) await wait(10)
  assert.equal(service.status().connectionState, 'connected')
  assert.equal(service.status().historyIncomplete, false)
  assert.equal(bridge.receivers.size, 2)
  await service.idle()
  bridge.ingest('one')
  bridge.ingest('two')
  await service.idle()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const ctx = new Context()
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port, protocol: 'http:', register({ handler }) {
    server.on('request', handler)
    return () => server.off('request', handler)
  } })
  unregister = registerHttp(ctx, { store, dingtalk: service, ready: Promise.resolve() })
  await exercise(`http://127.0.0.1:${port}`, service, bridge, store.db, memoryDir)
  assert.equal(errors.length, 0, 'unexpected service errors')
} catch (error) {
  console.error('FAIL e2e', error.message)
  process.exitCode = 1
} finally {
  try {
    unregister?.()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await service?.stop()
    store?.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
}
if (!process.exitCode) console.log('PASS e2e (isolated loopback, zero DWS processes)')
