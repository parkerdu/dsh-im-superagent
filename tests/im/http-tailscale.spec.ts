import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHttp, sameOrigin, type HttpHost } from '../../src/app/http.ts'
import { caller, imCaller } from '../../src/client/api.ts'
import { loadProtectedImage } from '../../src/client/ding-avatar.tsx'
import { account, dm, fixture } from '../fixtures/dingtalk.ts'

const name = 'mac.tail1234.ts.net'
const browser = (host = name) => ({
  origin: 'https://' + host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https',
  'sec-fetch-site': 'same-origin', 'x-orchestrator-request': '1',
})
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function mount() {
  const f = await fixture()
  cleanup.push(f.close)
  let handle!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  let peer: string | undefined
  const server = createServer((req, res) => {
    if (peer) Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true })
    void handle(req, res)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port
  const ctx = new Context()
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port, register(route: { handler: typeof handle }) {
    handle = route.handler
    return () => {}
  } })
  registerHttp(ctx, { dingtalk: f.service, ready: Promise.resolve() } as unknown as HttpHost)
  const base = 'http://127.0.0.1:' + port
  const send = async (path: string, body?: object, headers: Record<string, string | undefined> = browser()) => {
    const sent = Object.fromEntries(Object.entries(headers).filter((pair): pair is [string, string] => pair[1] !== undefined))
    const res = await fetch(base + '/orchestrator/api/' + path, {
      method: body ? 'POST' : 'GET', headers: sent, body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  return { ...f, base, send, setPeer(value: string) { peer = value } }
}

it('binds grants to one verified HTTPS origin, one send and a 30 second lifetime', async () => {
  const f = await mount()
  f.ingest('incoming')
  await f.service.idle()
  expect(await f.send('im/status')).toMatchObject({ status: 200, body: { mode: 'normal' } })
  const path = 'im/dingtalk/conversations/' + dm.id + '/'
  const input = { profile: account.profile, text: 'Synthetic reply', clientMsgId: 'test-serve-1' }
  const issue = async () => {
    const result = await f.send(path + 'approval', input, { ...browser(), 'x-forwarded-host': name.toUpperCase() })
    expect(result).toMatchObject({ status: 200, body: { grant: expect.any(String) } })
    return { ...input, grant: result.body.grant }
  }
  const expired = await issue()
  f.advance(30_000)
  expect((await f.send(path + 'send', expired)).status).toBe(403)
  const approved = await issue()
  const other = browser('other.tail1234.ts.net')
  for (const headers of [other, browser(name + ':8443')]) {
    expect(await f.send(path + 'send', approved, headers)).toMatchObject({ status: 403, body: { dingtalkCode: 'approval_invalid' } })
  }
  for (const site of [undefined, 'cross-site', 'same-site']) {
    const headers = { ...browser(), 'sec-fetch-site': site }
    expect((await f.send(path + 'approval', input, headers)).status).toBe(403)
    expect((await f.send(path + 'send', approved, headers)).status).toBe(403)
    expect((await f.send(path + 'auto-release', { profile: account.profile, enabled: true, confirmed: true }, headers)).status).toBe(403)
  }
  expect(f.service.releases.list()).toHaveLength(0)
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(await f.send(path + 'send', approved)).toMatchObject({ status: 200, body: { state: 'sent' } })
  for (const headers of [other, browser()]) expect((await f.send(path + 'send', approved, headers)).status).toBe(403)
  expect(f.dws.send).toHaveBeenCalledTimes(1)
})

it('rejects malformed, ambiguous or mismatched proxy requests before routing', async () => {
  const f = await mount()
  const get = async (changes: Record<string, string | undefined>) => (await f.send('im/status', undefined, { ...browser(), ...changes })).status
  expect(await get({})).toBe(200)
  for (const host of ['evil-ts.net', 'mac.ts.net.evil.com', 'ts.net', 'a..ts.net', '-a.ts.net', 'a-.ts.net', 'a_b.ts.net',
    'a'.repeat(64) + '.ts.net', name + '.', name + ':65536']) expect(await get(browser(host)), host).toBe(403)
  for (const origin of [undefined, 'null', 'http://' + name, 'https://evil.tail1234.ts.net', 'https://user:pass@' + name,
    'https://' + name + '/path', 'https://' + name + '?x', 'https://' + name + ':8443', 'https://%6dac.tail1234.ts.net']) {
    expect(await get({ origin }), origin).toBe(403)
  }
  for (const changes of [
    { 'x-forwarded-host': 'a.ts.net, b.ts.net' }, { 'x-forwarded-host': name + ', ' + name },
    { 'x-forwarded-proto': 'http' }, { 'x-forwarded-proto': undefined }, { 'x-forwarded-proto': 'https, http' },
    { 'sec-fetch-site': 'cross-site' }, { 'x-orchestrator-request': undefined }, { 'tailscale-funnel-request': '?1' },
    { origin: f.base }, { origin: undefined, 'x-forwarded-host': undefined },
  ]) expect(await get(changes)).toBe(403)
  f.setPeer('192.0.2.1')
  expect(await get({ 'x-forwarded-for': '127.0.0.1' })).toBe(403)
})

it('accepts the preserved Host and loopback socket forms, without trusting an ambiguous Host', () => {
  const headers = { host: name + ':8443', origin: 'https://' + name + ':8443', 'x-orchestrator-request': '1' }
  const req = { headers, method: 'GET' }
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    expect(sameOrigin({ ...req, socket: { remoteAddress } }, 3000)).toBe(true)
  }
  expect(sameOrigin(req, 3000)).toBe(false)
  const local = { ...req, socket: { remoteAddress: '::1' } }
  expect(sameOrigin({ ...local, headers: { ...headers, host: name } }, 3000)).toBe(false)
  expect(sameOrigin({ ...local, headersDistinct: { host: [headers.host, name] } }, 3000)).toBe(false)
  expect(sameOrigin({ ...local, headers: { ...headers, host: '[::1]:3000', origin: 'http://[::1]:3000' } }, 3000)).toBe(true)
})

it('keeps browser reads and protected images on the authenticated origin and cannot dispatch writes via read/', async () => {
  const f = await mount()
  f.ingest('question')
  await f.service.idle()
  const bitmap = { type: 'image/png' as const, body: Buffer.from('synthetic') }
  vi.spyOn(f.service, 'avatar').mockResolvedValue(bitmap)
  vi.spyOn(f.service, 'media').mockResolvedValue(bitmap)
  const transport = globalThis.fetch
  vi.stubGlobal('location', new URL(browser().origin))
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    expect(path).toMatch(/^\/orchestrator\/api\//)
    expect(init).toMatchObject({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error', referrerPolicy: 'origin' })
    const headers = new Headers(init.headers)
    // Simulate browser and Serve headers. Same-origin GET has no Origin.
    for (const [key, value] of Object.entries(browser())) {
      if (key !== 'x-orchestrator-request' && !(key === 'origin' && init.method === 'GET')) headers.set(key, value)
    }
    return transport(f.base + path, { ...init, headers })
  })
  const messages = () => ({ offline: 'offline', notRunning: 'offline', serverError: String, requestFailed: String, setup: String, user: String })
  const call = caller(messages), im = imCaller(messages)
  const profile = account.profile
  const { drafts } = await call('GET dingtalk/conversations/:id/messages', { id: dm.id, query: { profile } })
  expect(drafts[0]?.id).toBe(f.draft().id)
  const { id, revision } = f.draft()
  await im('POST im/:channel/drafts/:id/correct', { id, body: { profile, revision, correctionFeedback: 'Shorter', action: 'once' } })
  await f.service.idle()
  expect(f.draft().revision).toBe(revision + 1)
  await im('PATCH im/:channel/settings', { body: { filterServiceAccounts: true } })
  await im('POST im/:channel/conversations/:id/auto-release', { id: dm.id, body: { profile, enabled: true, confirmed: true } })
  const settings = () => im('GET im/:channel/settings')
  expect(await settings()).toMatchObject({ filterServiceAccounts: true, releasePolicy: { whitelist: [dm.id] } })
  await im('POST im/:channel/release-policy', { body: { profile, id: dm.id, rule: 'blacklist', confirmed: true } })
  expect(await settings()).toMatchObject({ releasePolicy: { whitelist: [], blacklist: [dm.id] } })
  for (const kind of ['avatar', 'media']) {
    const blob = await loadProtectedImage('/orchestrator/api/dingtalk/' + kind + '/' + 'A'.repeat(32), new AbortController().signal)
    expect(await blob.text()).toBe('synthetic')
  }
  vi.unstubAllGlobals()
  expect((await f.send('read/im/mode', { mode: 'drill' })).status).toBe(404)
  expect(f.service.releases.mode()).toBe('normal')
  expect(f.dws.send).not.toHaveBeenCalled()
})
