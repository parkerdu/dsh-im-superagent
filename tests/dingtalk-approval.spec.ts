import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { PanelApproval } from '../src/dingtalk/approval.ts'
import type { Generate, MemoryInput } from '../src/dingtalk/memory.ts'
import { normalizeOutbound } from '../src/dingtalk/text.ts'
import { account, dm, event, fixture, group, historical, panelSecret, reply } from './fixtures/dingtalk.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const finish of cleanup.splice(0).reverse()) await finish() })
async function httpFixture(generate: Generate = async task => task === 'draft' ? { text: '【AI拟稿】Synthetic draft' } : { entries: [] }) {
  const f = await fixture(generate)
  cleanup.push(f.close)
  f.ingest('a')
  f.ingest('b', { target: group })
  f.ingest('c', { at: f.time() - 1000 })
  await f.service.idle()
  let handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const { port } = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${port}`
  const ctx = new Context()
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port, protocol: 'http:', register: (route: { handler: typeof handler }) => {
    handler = route.handler
    return () => {}
  } })
  registerHttp(ctx, { store: f.store, dingtalk: f.service, ready: Promise.resolve() } as HttpHost)
  const browser = { origin, 'sec-fetch-site': 'same-origin' }
  const request = async (method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}/orchestrator/api/${path}`, {
      method, headers: { 'x-orchestrator-request': '1', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() as Record<string, string>, cookie: response.headers.get('set-cookie') }
  }
  const post = (path: string, body: object, headers?: Record<string, string>) => request('POST', `dingtalk/${path}`, body, headers)
  const unlock = async () => {
    const response = await post('panel/unlock', { secret: panelSecret }, browser)
    expect(response.status).toBe(200)
    expect(response.cookie).toMatch(/Path=\/orchestrator\/api\/dingtalk\/; HttpOnly; SameSite=Strict; Max-Age=28800/)
    return { ...browser, cookie: response.cookie!.split(';')[0]!, 'x-dingtalk-panel-proof': response.body.proof! }
  }
  const drafts = f.service.messages(dm.id, account.profile).drafts
  return { ...f, browser, request, post, unlock, original: drafts.find(draft => draft.replyTo === 'a')!, edited: f.draft(group.id) }
}

it('requires operator bootstrap and both session credentials on real HTTP approval and outbound routes', async () => {
  const f = await httpFixture()
  const draft = `drafts/${f.original.id}`
  const manual = `conversations/${dm.id}`
  const review = { profile: account.profile, revision: f.original.revision }
  const input = { profile: account.profile, text: 'Hello', clientMsgId: 'mock-client-1' }
  for (const [path, body] of [[draft, review], [manual, input]] as const) {
    for (const action of ['approval', 'send']) {
      expect(await f.post(`${path}/${action}`, body)).toMatchObject({ status: 403, body: { dingtalkCode: 'approval_required' } })
      expect(await f.post(`${path}/${action}`, body, f.browser)).toMatchObject({ status: 403, body: { dingtalkCode: 'approval_required' } })
    }
  }
  expect(await f.post('panel/unlock', { secret: '0'.repeat(64) }, f.browser)).toMatchObject({ status: 403, cookie: null })
  expect(await f.post('panel/unlock', { secret: panelSecret })).toMatchObject({ status: 403, cookie: null })
  const auth = await f.unlock()
  const { cookie, 'x-dingtalk-panel-proof': proof } = auth
  expect(await f.post(`${draft}/approval`, review, { ...f.browser, cookie })).toMatchObject({ status: 403 })
  expect(await f.post(`${draft}/approval`, review, { ...f.browser, 'x-dingtalk-panel-proof': proof })).toMatchObject({ status: 403 })
  expect(await f.post(`${draft}/approval`, review, { ...auth, 'sec-fetch-site': 'same-site' })).toMatchObject({ status: 403 })
  expect(await f.post(`${draft}/approval`, review, { ...auth, origin: 'http://localhost:1234' })).toMatchObject({ status: 403 })
  expect(await f.post(`${draft}/send`, review, auth)).toMatchObject({ status: 403, body: { dingtalkCode: 'approval_invalid' } })
  expect(f.dws.send).not.toHaveBeenCalled()
})

it.each([null, '', ' \t\u00a0'])('requires a peer or an archived reference on outbound HTTP routes (stored peer %j)', async peerId => {
  const f = await httpFixture()
  const auth = await f.unlock()
  using issue = vi.spyOn(PanelApproval.prototype, 'issue')
  const profile = account.profile
  const id = 'directory-direct'
  const path = `conversations/${id}`
  const target = { id, kind: 'dm' as const, title: 'Directory direct', updatedAt: f.time(), ...(peerId === null ? {} : { peerId }) }
  const input = { profile, text: 'Synthetic manual text', clientMsgId: 'directory-client-1' }
  const rejected = { status: 400, body: { error: 'peer_id_required', dingtalkCode: 'peer_id_required' } }
  const readState = () => f.store.db.prepare('SELECT readSeq FROM dt_conversation WHERE profile=? AND id=?').get(profile, id)
  const sendCount = () => f.store.db.prepare('SELECT COUNT(*) AS count FROM dt_send').get()
  f.dws.directory.mockResolvedValue([target])
  expect(await f.post('conversations/refresh', { profile })).toMatchObject({ status: 200, body: { count: 1 } })
  const history = { ...historical('display-only', f.time() - 1000).message, conversation: id }
  f.dws.recentMessages.mockResolvedValue([history])
  expect(await f.post(`${path}/messages/refresh`, { profile })).toMatchObject({ status: 200, body: { count: 1 } })
  expect(await f.request('GET', `dingtalk/${path}/messages?profile=${profile}`)).toMatchObject({ status: 200, body: {
    messages: [expect.objectContaining({ id: history.id, displayOnly: true })], drafts: [],
  } })
  expect(f.dws.recentMessages.mock.calls[0]?.[1]).toMatchObject({ id, peerId })
  expect(readState()).toEqual({ readSeq: 0 })
  for (const action of ['approval', 'send']) {
    for (const replyToMsgId of [undefined, '', ' \t', 'unknown', 'b', history.id]) {
      expect(await f.post(`${path}/${action}`, { ...input, replyToMsgId }, auth)).toMatchObject(rejected)
    }
  }

  // Preserve an archived reference while recreating the legacy missing-peer row.
  const receive = (messageId: string) => f.dws.listeners.get('all-direct')!.receive({ ...event(messageId, { at: f.time() }),
    conversation_id: id, sender_open_dingtalk_id: 'D-mock-directory-peer' })
  receive('archived-reference')
  await f.service.idle()
  const draft = f.draft(id)
  const draftPath = `drafts/${draft.id}`
  f.store.db.prepare('UPDATE dt_conversation SET peerId=? WHERE profile=? AND id=?').run(peerId, profile, id)
  f.store.db.prepare("UPDATE dt_draft SET value=json_remove(value, '$.replyTo') WHERE id=?").run(draft.id)
  const review = { profile, revision: draft.revision }
  for (const action of ['approval', 'send']) {
    expect(await f.post(`${draftPath}/${action}`, review, auth)).toMatchObject(rejected)
    expect(await f.post(`${draftPath}/${action}`, { ...review, text: 'Synthetic edit' }, auth)).toMatchObject(rejected)
  }
  expect(issue).not.toHaveBeenCalled()
  expect(sendCount()).toEqual({ count: 0 })
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(f.draft(id).state).toBe('pending_review')

  const read = async () => (await f.request('GET', 'dingtalk/conversations')).body
  expect(await f.post('conversations/refresh', { profile })).toMatchObject({ status: 200 })
  expect(await f.post(`${path}/messages/refresh`, { profile })).toMatchObject({ status: 200 })
  expect(await f.request('GET', `dingtalk/${path}/messages?profile=${profile}`)).toMatchObject({ status: 200 })
  expect(await read()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id, unreadCount: 1 })]) })
  expect(readState()).toEqual({ readSeq: 0 })
  expect(await f.post(`${path}/mark`, { profile })).toMatchObject({ status: 200 })
  expect(await read()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id, unreadCount: 0 })]) })
  expect(readState()!.readSeq).toBeGreaterThan(0)

  const send = async (route: string, body: object) => {
    const approval = await f.post(`${route}/approval`, body, auth)
    expect(approval).toMatchObject({ status: 200, body: { grant: expect.any(String) } })
    expect(await f.post(`${route}/send`, { ...body, grant: approval.body.grant }, auth))
      .toMatchObject({ status: 200, body: { state: 'sent' } })
  }
  await send(path, { ...input, replyToMsgId: 'archived-reference' })
  f.store.db.prepare("UPDATE dt_draft SET value=json_set(value, '$.replyTo', ?) WHERE id=?").run('archived-reference', draft.id)
  await send(draftPath, { ...review, text: 'Synthetic quoted edit' })
  const direct = { ...input, clientMsgId: 'directory-client-2' }
  const storePeer = f.store.db.prepare('UPDATE dt_conversation SET peerId=? WHERE profile=? AND id=?')
  storePeer.run('D-mock-directory-peer', profile, id)
  const approval = await f.post(`${path}/approval`, direct, auth)
  expect(approval).toMatchObject({ status: 200, body: { grant: expect.any(String) } })
  const outbound = { ...direct, grant: approval.body.grant }
  storePeer.run(peerId, profile, id)
  expect(await f.post(`${path}/send`, outbound, auth)).toMatchObject(rejected)
  expect(sendCount()).toEqual({ count: 2 })
  expect(f.dws.send).toHaveBeenCalledTimes(2)
  f.advance(1000)
  receive('peer-backfill')
  await f.service.idle()
  expect(await f.post(`${path}/send`, outbound, auth)).toMatchObject({ status: 200, body: { state: 'sent' } })
  expect(f.dws.send.mock.calls.map(([, target, , , quote]) => [target.id, target.peerId, quote])).toEqual([
    [id, peerId, 'archived-reference'], [id, peerId, 'archived-reference'], [id, 'D-mock-directory-peer', undefined],
  ])
})

it('binds one short-lived approval to session, profile, target, reference, normalized text, mode, ID and revision', async () => {
  const f = await httpFixture()
  const auth = await f.unlock(), otherSession = await f.unlock()
  const manual = `conversations/${dm.id}`, original = `drafts/${f.original.id}`, edited = `drafts/${f.edited.id}`
  const base = { profile: account.profile }
  const manualInput = { ...base, text: '[AI draft]Plain manual', clientMsgId: 'mock-client-1', replyToMsgId: 'a' }
  const request = async (path: string, data: object) => {
    const response = await f.post(`${path}/approval`, data, auth)
    expect(response.status).toBe(200)
    return response.body.grant!
  }
  const manualGrant = await request(manual, manualInput)
  for (const tampered of [{ text: 'Different text' }, { replyToMsgId: 'c' }, { clientMsgId: 'changed-1' }, { profile: 'other' }]) {
    expect((await f.post(`${manual}/send`, { ...manualInput, ...tampered, grant: manualGrant }, auth)).status).toBeGreaterThanOrEqual(400)
  }
  expect((await f.post(`conversations/${group.id}/send`, { ...manualInput, replyToMsgId: 'b', grant: manualGrant }, auth)).status).toBe(403)
  expect((await f.post(`${manual}/send`, { ...manualInput, grant: manualGrant }, otherSession)).status).toBe(403)
  const review = { ...base, revision: f.original.revision }
  const draftGrant = await request(original, review)
  expect((await f.post(`${original}/send`, { ...review, revision: review.revision + 1, grant: draftGrant }, auth)).status).toBe(409)
  expect((await f.post(`${original}/send`, { ...review, text: f.original.text, grant: draftGrant }, auth)).status).toBe(403)
  expect((await f.post(`${edited}/send`, { ...base, revision: f.edited.revision, grant: draftGrant }, auth)).status).toBe(403)
  expect((await f.post(`${original}/send`, { ...review, replyToMsgId: 'b', grant: draftGrant }, auth)).status).toBe(400)
  expect((await f.post(`${manual}/send`, { ...manualInput, grant: draftGrant }, auth)).status).toBe(403)
  expect(f.dws.send).not.toHaveBeenCalled()
  const results = await Promise.all(Array.from({ length: 2 }, () =>
    f.post(`${manual}/send`, { ...manualInput, text: 'Plain manual', grant: manualGrant }, auth)))
  expect(results.map(result => result.status).sort()).toEqual([200, 403])
  expect(await f.post(`${original}/send`, { ...review, grant: draftGrant }, auth)).toMatchObject({ status: 200, body: { state: 'sent' } })
  expect((await f.post(`${original}/send`, { ...review, grant: draftGrant }, auth)).status).toBe(409)
  const edit = { ...base, revision: f.edited.revision, text: '[Superagent draft]Plain edit' }
  const expired = await request(edited, edit)
  f.advance(30_001)
  expect((await f.post(`${edited}/send`, { ...edit, grant: expired }, auth)).status).toBe(403)
  const editGrant = await request(edited, edit)
  expect(await f.post(`${edited}/send`, { ...edit, grant: editGrant }, auth)).toMatchObject({ status: 200, body: { state: 'sent' } })
  expect(f.dws.send.mock.calls.map(([, target, text, , quote]) => [target.id, text, quote]))
    .toEqual([[dm.id, 'Plain manual', 'a'], [dm.id, 'Synthetic draft', 'a'], [group.id, 'Plain edit', 'b']])
})

it('requires a fresh click for a definite failure and a fresh confirmation if more context arrives after a grant', async () => {
  const f = await httpFixture()
  const auth = await f.unlock()
  const path = `drafts/${f.original.id}`
  const input = { profile: account.profile, revision: f.original.revision }
  const { body } = await f.post(`${path}/approval`, input, auth)
  f.advance(1000)
  f.ingest('new')
  expect((await f.post(`${path}/send`, { ...input, grant: body.grant }, auth)).status).toBe(409)
  const confirmed = { ...input, forceSendIfStale: true }
  const staleGrant = (await f.post(`${path}/approval`, confirmed, auth)).body.grant
  f.advance(1000)
  f.ingest('another')
  expect((await f.post(`${path}/send`, { ...confirmed, grant: staleGrant }, auth)).status).toBe(403)
  const grant = (await f.post(`${path}/approval`, confirmed, auth)).body.grant
  f.dws.send.mockResolvedValueOnce(reply('failed'))
  expect((await f.post(`${path}/send`, { ...confirmed, grant }, auth)).body.state).toBe('send_failed')
  expect((await f.post(`${path}/send`, { ...confirmed, grant }, auth)).status).toBe(403)
  const retry = (await f.post(`${path}/approval`, confirmed, auth)).body.grant
  expect((await f.post(`${path}/send`, { ...confirmed, grant: retry }, auth)).body.state).toBe('sent')
  expect(f.dws.send).toHaveBeenCalledTimes(2)
})

it('displays and approves a stored draft from before normalization without forwarding its internal label', async () => {
  const f = await httpFixture()
  const auth = await f.unlock()
  f.store.db.prepare("UPDATE dt_draft SET value=json_set(value, '$.text', ?, '$.originalText', ?) WHERE id=?")
    .run('AI draft: Legacy review', 'AI draft: Legacy review', f.original.id)
  expect(f.service.messages(dm.id, account.profile).drafts.find(draft => draft.id === f.original.id)?.text).toBe('Legacy review')
  const path = `drafts/${f.original.id}`
  const input = { profile: account.profile, revision: f.original.revision }
  const grant = (await f.post(`${path}/approval`, input, auth)).body.grant
  expect((await f.post(`${path}/send`, { ...input, grant }, auth)).body.state).toBe('sent')
  expect(f.dws.send.mock.calls[0]?.[2]).toBe('Legacy review')
})

it('retries only the requested HTTP projection through a later memory queue pass', async () => {
  const f = await httpFixture(async (kind, value) => {
    if (kind === 'draft') return { text: 'Review' }
    const input = value as MemoryInput
    if (kind === 'correction') return { entries: [{ file: 'memory', key: 'style', text: 'Group correction' }] }
    if (input.sourceId === 'people-blocked') return { entries: [{ file: 'people', key: 'role', text: 'Direct contact' }] }
    if (input.sourceId === 'queued-after-retry') return { entries: [{ file: 'notes', key: 'check', text: 'Queue advanced' }] }
    return { entries: [] }
  })
  const people = join(f.memory, 'people.md'), memory = join(f.memory, 'memory.md')
  writeFileSync(people, 'Unmanaged people file')
  writeFileSync(memory, 'Unmanaged preferences file')
  f.ingest('people-blocked')
  const { jobId: correctionId } = f.service.correct(f.edited.id, account.profile, f.edited.revision, 'Group correction')
  await f.service.idle()
  const directId = f.service.memoryView(dm.id, account.profile).projections[0]!.id
  const retry = (id: string, conversation: string) => f.request('POST', `memory/projections/${id}/retry`, { profile: account.profile, conversation })
  const view = (conversation: string) => f.request('GET', `memory/overview?${new URLSearchParams({ profile: account.profile, conversation })}`)
  expect(await view(dm.id)).toMatchObject({ status: 200, body: { projections: [{ id: directId, path: 'people.md', error: 'foreign' }] } })
  expect(await view(group.id)).toMatchObject({ status: 200, body: { projections: [{ id: correctionId, path: 'memory.md', error: 'foreign' }] } })

  rmSync(people)
  rmSync(memory)
  expect(await retry(correctionId!, dm.id)).toMatchObject({ status: 404 })
  expect(await retry(directId, dm.id)).toMatchObject({ status: 200, body: { retried: true } })
  f.advance(1000)
  f.ingest('queued-after-retry')
  await f.service.idle()
  expect(await view(dm.id)).toMatchObject({ status: 200, body: { projections: [], peopleMd: expect.stringContaining('Direct contact'),
    jobs: expect.arrayContaining([expect.objectContaining({ id: directId, state: 'committed' })]),
    notes: [expect.objectContaining({ content: expect.stringContaining('Queue advanced') })] } })
  expect(await view(group.id)).toMatchObject({ status: 200, body: { memoryMd: '',
    projections: [{ id: correctionId, path: 'memory.md', error: 'foreign' }],
    jobs: expect.arrayContaining([expect.objectContaining({ id: correctionId, state: 'blocked' })]) } })
  expect(f.draft(group.id).state).toBe('regenerating')
  expect(existsSync(memory)).toBe(false)

  expect(await retry(correctionId!, group.id)).toMatchObject({ status: 200, body: { retried: true } })
  await f.service.idle()
  expect(await view(group.id)).toMatchObject({ status: 200, body: { projections: [], memoryMd: expect.stringContaining('Group correction'),
    jobs: expect.arrayContaining([expect.objectContaining({ id: correctionId, state: 'committed' })]) } })
  expect(f.draft(group.id).state).toBe('pending_review')
  expect(readFileSync(memory, 'utf8')).toContain('Group correction')
})

it.each([
  [' AI拟稿：你好\r\n第二行 ', '你好\n第二行 '],
  ['AI draft:\nSuperagent draft: Reply', 'Reply'],
  ['【AI 拟稿】\n正文', '正文'],
  ['[Superagent draft] Reply', 'Reply'],
  ['【AI拟稿】收到', '收到'],
  ['[AI draft]Hello', 'Hello'],
  ['[Superagent draft]Hello', 'Hello'],
  ['AI drafting is important.', 'AI drafting is important.'],
  ['AI draft policy: reply in full', 'AI draft policy: reply in full'],
  ['  Text with AI拟稿：inside  ', '  Text with AI拟稿：inside  '],
  ['Text with [AI draft] inside', 'Text with [AI draft] inside'],
  ['[AI draft](https://example.test)', '[AI draft](https://example.test)'],
])('normalizes only the explicit internal starting label in %j', (before, after) => {
  expect(normalizeOutbound(before)).toBe(after)
  expect(normalizeOutbound(normalizeOutbound(before))).toBe(after)
})
