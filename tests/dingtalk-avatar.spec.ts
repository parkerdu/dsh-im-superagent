import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { AvatarProxy, avatarPrefix, requestAvatar } from '../src/dingtalk/avatar.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'

const request = vi.hoisted(() => vi.fn())
vi.mock('node:https', () => ({ request }))
afterEach(() => request.mockReset())
const url = 'https://static-legacy.dingtalk.com/media/fixture.png'
const publicAddress = { address: '8.8.8.8', family: 4 }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGZ0AAAAASUVORK5CYII=', 'base64')
const reply = (statusCode = 200, type = 'image/png', chunks = [png], headers = {}) => ({
  statusCode, headers: { 'content-type': type, ...headers }, body: Readable.from(chunks), close: vi.fn(),
})
const profile = 'fixture:operator'
const other = 'fixture:other'
const signal = new AbortController().signal
const fixture = (response = reply()) => {
  const io = { resolve: vi.fn(async (_host: string) => [publicAddress]), request: vi.fn(async () => response) }
  let time = 1000
  const avatars = new AvatarProxy(signal, io, () => time)
  const key = avatars.register(profile, url)!.slice(avatarPrefix.length)
  return { avatars, io, key, response, clock: (ms: number) => { time += ms } }
}

it('uses scoped opaque keys, a pinned public address, bounded TTL, and one fetch per key', async () => {
  const { avatars, io, clock, key } = fixture()
  expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/)
  expect(avatars.register(profile, url)).toBe(avatarPrefix + key)
  expect(avatars.register(other, url)).not.toBe(avatarPrefix + key)
  expect(await avatars.read(other, key, signal)).toBeUndefined()
  expect(await avatars.read(profile, 'unknown', signal)).toBeUndefined()
  expect(await avatars.read(profile, 'A'.repeat(32), signal)).toBeUndefined()
  expect(await avatars.read(profile, key, AbortSignal.abort())).toBeUndefined()
  expect(io.resolve).not.toHaveBeenCalled()
  const expected = { type: 'image/png', body: png }
  await expect(Promise.all([avatars.read(profile, key, signal), avatars.read(profile, key, signal)])).resolves.toEqual([expected, expected])
  expect(io.resolve).toHaveBeenCalledExactlyOnceWith('static-legacy.dingtalk.com')
  expect(io.request).toHaveBeenCalledExactlyOnceWith(new URL(url), publicAddress, expect.any(AbortSignal))
  clock(5 * 60_000 - 1)
  await expect(avatars.read(profile, key, signal)).resolves.toEqual(expected)
  clock(2)
  io.request.mockResolvedValueOnce(reply())
  await expect(avatars.read(profile, key, signal)).resolves.toEqual(expected)
  expect(io.request).toHaveBeenCalledTimes(2)
})

it('pins lookup without changing TLS hostname or adding credential headers', async () => {
  request.mockImplementation((_url, _request, response) => {
    const stream = Readable.from([png])
    response(Object.assign(stream, { headers: { 'content-type': 'image/png' }, statusCode: 200 }))
    return { on: vi.fn(), end: vi.fn() }
  })
  const response = await requestAvatar(new URL(url), publicAddress, signal)
  const [target, options] = request.mock.calls[0]!
  expect(target.hostname).toBe('static-legacy.dingtalk.com')
  expect(options).toMatchObject({ agent: false, family: 4, signal,
    headers: { Accept: 'image/png, image/jpeg, image/gif, image/webp' } })
  expect(Object.keys(options.headers)).toEqual(['Accept'])
  expect(options.rejectUnauthorized).not.toBe(false)
  const callback = vi.fn()
  options.lookup(target.hostname, {}, callback)
  expect(callback).toHaveBeenCalledExactlyOnceWith(null, publicAddress.address, publicAddress.family)
  response.close()
})

it.each([
  'http://static-legacy.dingtalk.com/media/a.png', 'https://static-legacy.dingtalk.com:444/media/a.png',
  'https://user:pass@static-legacy.dingtalk.com/media/a.png', 'https://@static-legacy.dingtalk.com/media/a.png',
  'https://static-legacy.dingtalk.com.example.com/media/a.png', 'https://example.com/media/a.png',
  'https://static-legacy.dingtalk.com./media/a.png', 'https://static-legacy.dingtalk.com/media/a.png#x',
  'https://static-legacy.dingtalk.com/media/a.png?fixture=1', 'https://static-legacy.dingtalk.com/asset/a.png',
])('rejects non-public-resource URLs before resolving (%s)', value => {
  const { avatars, io } = fixture()
  expect(avatars.register(profile, value)).toBeUndefined()
  expect(io.resolve).not.toHaveBeenCalled()
})

it.each([
  ['127.1.2.3', 4], ['0.1.2.3', 4], ['10.0.0.1', 4], ['169.254.1.2', 4], ['172.31.0.1', 4],
  ['192.168.0.1', 4], ['100.64.1.2', 4], ['192.0.0.2', 4], ['198.18.0.1', 4], ['224.1.2.3', 4],
  ['192.0.2.1', 4], ['::1', 6], ['::ffff:127.0.0.1', 6], ['::ffff:0808:0808', 6], ['fc00::1', 6],
  ['fe80::1', 6], ['ff02::1', 6], ['2001:db8::1', 6], ['2002:7f00:1::', 6], ['64:ff9b::7f00:1', 6],
  ['8.8.8.8', 6], ['2001:4860::8888%bad', 6],
] as const)('rejects all responses containing a non-public answer (%s)', async (address, family) => {
  const { avatars, io, key } = fixture()
  io.resolve.mockResolvedValueOnce([publicAddress, { address, family }])
  await expect(avatars.read(profile, key, signal)).resolves.toBeUndefined()
  expect(io.request).not.toHaveBeenCalled()
})

it.each([
  () => reply(302, 'image/png', [], { location: 'https://example.com/media/a.png' }),
  () => reply(200, 'image/svg+xml', [Buffer.from('<svg/>')]),
  () => reply(200, 'text/html', [Buffer.from('<html></html>')]),
  () => reply(200, 'image/png', [Buffer.from('<html></html>')]),
  () => reply(200, 'image/png', [png], { 'content-length': '524289' }),
  () => reply(200, 'image/png', [png, Buffer.alloc(512 * 1024)]),
  () => reply(200, 'image/png', [png], { 'content-length': String(png.length - 1) }),
  () => reply(200, 'image/png', [png], { 'content-encoding': 'gzip' }),
  () => reply(404),
])('discards an invalid response and backs off before fetching again', async (responseFactory) => {
  const { avatars, io, clock, key, response } = fixture(responseFactory())
  await expect(avatars.read(profile, key, signal)).resolves.toBeUndefined()
  expect(response.close).toHaveBeenCalledOnce()
  await expect(avatars.read(profile, key, signal)).resolves.toBeUndefined()
  expect(io.request).toHaveBeenCalledOnce()
  clock(30_001)
  io.request.mockResolvedValueOnce(reply())
  await expect(avatars.read(profile, key, signal)).resolves.toEqual({ type: 'image/png', body: png })
})

it('passes a deadline, permits request cancellation, and caps concurrent upstream requests', async () => {
  const slow = Promise.withResolvers<ReturnType<typeof reply>>()
  const { avatars, io, key } = fixture()
  const upstreamSignals: AbortSignal[] = []
  io.request.mockImplementation((...args: unknown[]) => {
    upstreamSignals.push(args[2] as AbortSignal)
    return slow.promise
  })
  const abort = new AbortController()
  const read = avatars.read(profile, key, abort.signal)
  const otherReads = Array.from({ length: 3 }, (_, index) => avatars.read(profile,
    avatars.register(profile, url.replace('fixture', String(index)))!.slice(avatarPrefix.length), signal))
  const excess = avatars.register(profile, url.replace('fixture', 'excess'))!.slice(avatarPrefix.length)
  expect(await avatars.read(profile, excess, signal)).toBeUndefined()
  await vi.waitFor(() => expect(io.request).toHaveBeenCalledTimes(4))
  abort.abort()
  expect(await read).toBeUndefined()
  expect(upstreamSignals.filter(value => value.aborted)).toHaveLength(1)
  slow.resolve(reply(503))
  await Promise.all(otherReads)
  const failure = fixture()
  failure.io.resolve.mockRejectedValueOnce(new Error('synthetic DNS failure'))
  await expect(failure.avatars.read(profile, failure.key, signal)).resolves.toBeUndefined()
  expect(failure.io.request).not.toHaveBeenCalled()
})

it('keeps the binary HTTP endpoint within the existing same-origin access boundary', async () => {
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const avatar = vi.fn(async () => ({ type: 'image/png', body: png }))
  const ctx = { webServer: { host: '127.0.0.1', port: 58199,
    register: (route: { handler: typeof handler }) => { handler = route.handler; return () => {} } } } as unknown as Context
  registerHttp(ctx, { ready: Promise.resolve(), dingtalk: { avatar } } as unknown as HttpHost)
  const invoke = async (headers: IncomingMessage['headers']) => {
    const res = { once: vi.fn(), off: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
    await handler({ method: 'GET', url: avatarPrefix + 'A'.repeat(32), headers } as IncomingMessage, res as unknown as ServerResponse)
    return res
  }
  expect((await invoke({ host: '127.0.0.1:58199' })).writeHead.mock.calls[0]?.[0]).toBe(403)
  expect((await invoke({ host: '127.0.0.1:58199', 'x-orchestrator-request': '1', origin: 'https://example.com' })).writeHead.mock.calls[0]?.[0]).toBe(403)
  expect(avatar).not.toHaveBeenCalled()
  const response = await invoke({ host: '127.0.0.1:58199', 'x-orchestrator-request': '1' })
  expect(response.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({
    'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
  }))
  expect(response.end).toHaveBeenCalledWith(png)
})
