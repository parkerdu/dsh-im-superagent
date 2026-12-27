import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Dws, incoming } from '../../src/channels/dingtalk/dws.ts'
import { downloadDwsMedia } from '../../src/channels/dingtalk/media.ts'
import { draftToolDenial } from '../../src/app/worker-tools.ts'
import { draftMedia } from '../../src/im-core/draft-images.ts'
import { MediaProxy, maxMediaBytes, mediaPrefix } from '../../src/im-core/media-proxy.ts'
import { account, dm, event, fixture, group } from '../fixtures/dingtalk.ts'

const id = '$demo_iW+abc/def='
const token = `[图片消息](mediaId=${id})`
const hint = ' 注意：如需下载使用dws chat message download-media命令下载'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGZ0AAAAASUVORK5CYII=', 'base64')
const signal = new AbortController().signal
const target = { profile: account.profile, messageId: 'test+msg=', conversation: 'cid/test+demo=', resourceId: id }

it('normalizes both stream kinds, atomic/shortcut history, quote and ordered rich text without exposing CLI instructions', () => {
  const raw = event('test', { text: token + hint })
  expect(incoming(raw, account, 'all-direct')?.message.text).toBe(token)
  const mixed = { ...event('group', { target: group }), content: JSON.stringify({ richText: [
    { text: '前' }, { type: 'picture', mediaId: id }, { text: '后' }, { mediaId: '@secondImage' },
  ] }), quoted_message: { message_id: 'first', content: token + hint } }
  expect(incoming(mixed, account, 'at-me')?.message).toMatchObject({
    mentioned: true, text: `前${token}后[图片消息](mediaId=@secondImage)`, replyQuote: { text: token },
  })
  const history = { openMessageId: 'open', messageId: 'legacy', openConversationId: dm.id, createTime: raw.timestamp,
    text: token, content: token + hint, messageType: 'image', resourceRefs: [
      { resourceIdType: 'mediaId', resourceId: id }, { resourceIdType: 'fileId', resourceId: '@otherFile' }] }
  expect(incoming(history, account, dm, 'display')?.message).toMatchObject({ id: 'open', text: token })
  expect(incoming({ ...history, content: undefined, text: '[图片]' }, account, dm, 'display')?.message.text).toBe(token)
  expect(incoming({ ...raw, content: { downloadCode: 'private' } }, account, 'all-direct')?.message.text).toBe('[图片消息]')
})

it('shares scoped cached images, prioritizes the source and quote, rejects oversize, MIME mismatch, invalid magic and traversal', async () => {
  const fetch = vi.fn(async () => ({ body: png, type: 'image/png' as const }))
  const media = new MediaProxy(signal, fetch)
  const source = incoming(event('source', { text: token + hint }), account, 'all-direct')!.message
  const older = { ...source, id: 'older', at: source.at - 800_000 }
  const result = draftMedia(media, account.profile, dm.id, { ...source, replyTo: older.id }, [older, source])
  const images = await result.loadImages!(signal)
  expect(images?.map(img => img.messageId)).toEqual(['source', 'older'])
  expect(result.source?.text).toBe('[图片]')
  expect(result.context.map(item => item.text)).toEqual(['[图片]', '[图片]'])
  expect((await draftMedia(media, account.profile, dm.id, { ...source, id: 'next', text: '这是什么？' }, [older, source]).loadImages!(signal))?.length).toBe(1)
  expect(fetch).toHaveBeenCalledTimes(2)
  const excessive = { ...source, text: [1,2,3,4].map(n => `[图片](mediaId=@morePic${n})`).join('') }
  expect(await draftMedia(media, account.profile, dm.id, excessive, []).loadImages!(signal)).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const body of [Buffer.from('<svg onload="bad"/>'), Buffer.concat([png, Buffer.alloc(maxMediaBytes)]), png]) {
    const proxy = new MediaProxy(signal, async () => ({ body, type: body === png ? 'image/gif' : 'image/png' }))
    expect(await proxy.fetch(target, signal)).toBeUndefined()
  }
  for (const bad of ['../other', '/tmp/name', 'foo/../bar', '--profile', 'x\\y', 'a\nb']) {
    expect(media.register({ ...target, conversation: bad })).toBeUndefined()
  }
})

it('degrades to a retriable owner notice with no reply, and cleans old archive rows on read', async () => {
  const f = await fixture(undefined, mock => Object.assign(mock, { media: new MediaProxy(signal, async () => undefined) }))
  try {
    const release = f.service.releases.change(account.profile, { globalEnabled: true }, true, f.auth)
    expect(release).toMatchObject({ releasePolicy: { globalEnabled: true }, releasePaused: false })
    f.advance(1000)
    f.ingest('failed', { text: token + hint })
    await f.service.idle()
    expect(f.draft()).toMatchObject({ state: 'generation_failed', draftError: expect.stringContaining('图片读取失败') })
    f.store.db.prepare("UPDATE dt_message SET text=?,value=json_set(value,'$.text',?)").run(token + hint, token + hint)
    const page = f.service.messages(dm.id, account.profile)
    expect(page.messages[0]?.text).toBe(token)
    expect(page.messages[0]?.media?.[id]).toMatch(/^\/orchestrator\/api\/dingtalk\/media\//)
    expect(f.service.conversations().items[0]?.preview).toBe('[图片]')
    expect(f.dws.send).not.toHaveBeenCalled()
  } finally { await f.close() }
})

it('runs fixed history argv and downloads only verified media.bin in a private directory, refusing symlinks and failed exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'history-test-'))
  try {
    const cli = join(root, 'stub.mjs')
    const outside = join(root, 'outside.png')
    writeFileSync(outside, png)
    writeFileSync(cli, `#!/usr/bin/env node
import {statSync,writeFileSync,symlinkSync} from 'node:fs'
const args=process.argv.slice(2)
if(args[0]!=='--profile'||args[1]!==${JSON.stringify(account.profile)}||args[2]!=='chat')process.exit(2)
if(args[4]==='list-by-ids')console.log(JSON.stringify({result:{messages:[${JSON.stringify({
      openMessageId: target.messageId, openConversationId: target.conversation, content: token + hint,
    })}]}}))
else if(args[4]==='download-media'&&(statSync('.').mode&511)===448&&args.includes('./media.bin')&&args.includes('${id}')){
 if(args.includes('link'))symlinkSync('${outside}','media.bin')
 else writeFileSync('media.bin',Buffer.from('${png.toString('base64')}','base64'))
 if(args.includes('fail'))process.exit(1)
}else process.exit(3)`, { mode: 0o700 })
    const dws = new Dws(cli, root, signal)
    const scope = { account: account.profile, conversation: target.conversation }
    const args = { command: 'dws chat message download-media', messageId: target.messageId } as const
    expect((await dws.readHistory(scope, args, signal)).bitmap?.body).toEqual(png)
    const path = dws.media.register(target)!
    expect((await dws.media.read(account.profile, path.slice(mediaPrefix.length), signal))?.body).toEqual(png)
    for (const messageId of ['link', 'fail', '../outside']) {
      expect(await downloadDwsMedia(cli, { ...target, messageId }, signal)).toBeUndefined()
    }
    await expect(dws.readHistory(scope, { ...args, output: '../bad' } as never, signal)).rejects.toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('allows only six structured DWS reads and keeps ordinary workspace shells while rejecting direct IM and protected data', () => {
  const guard = (name: string, args: unknown) => draftToolDenial(name, args, { stateDir: '/test-state' } as never, '/draft')
  for (const input of [{ command: 'dws chat +chat-list' }, { command: 'dws chat search', query: '评审' },
    { command: 'dws chat message list', conversationId: target.conversation }, { command: 'dws chat message search', query: '内容' },
    { command: 'dws chat message list-by-ids', messageId: 'm' }, { command: 'dws chat message download-media', messageId: 'm' }]) {
    expect(guard('dws_read', input)).toBeUndefined()
    expect(guard('dws_read', { ...input, profile: 'other' })).toBeTruthy()
  }
  for (const op of ['send', 'reply', 'recall', 'forward', 'edit', 'delete', 'create', 'update', 'add', 'remove', 'mute', 'set-pin-msg']) {
    expect(guard('dws_read', { command: 'dws chat message ' + op })).toBeTruthy()
  }
  for (const command of ['dws chat +messages-send', 'dws chat message list; echo bad', 'dws chat message list\nsh x',
    'd""ws chat message reply', 'lark-cli im send', 'curl https://api.dingtalk.com/send', 'curl https://127.0.0.1/',
    'echo ok > SOUL.md', 'cat .dsh/.credentials.yaml', 'cat ../notes', 'cat MEMORY.md']) {
    for (const tool of ['bash', 'pwsh', 'dws_read']) expect(guard(tool, { command })).toBeTruthy()
  }
  for (const command of ['python3 scripts/check.py', 'node -e "console.log(1)"', 'cat data/input | wc -l', 'curl -fsS https://example.org/data']) {
    expect(guard('bash', { command, workdir: 'sub/dir' })).toBeUndefined()
  }
  expect(guard('pwsh', { command: 'node ./scripts/run.js', workdir: '/draft/scripts' })).toBeUndefined()
  expect(guard('bash', { command: 'pwd', sandbox_permissions: 'danger-full-access' })).toBeTruthy()
  expect(guard('im_memory', { action: 'update_soul' })).toBeTruthy()
})

it('admits the exact draft root under .dsh without opening siblings or parents', () => {
  const stateDir = '/home/test/.dsh/data/dsh-im-superagent/state'
  const directory = join(stateDir, 'im-workspaces/dingtalk/im-draft-123')
  for (const path of [directory, directory + '-other', directory + '/..']) {
    for (const [name, args] of [['glob', { path }], ['grep', { path, pattern: 'hi' }], ['bash', { command: 'ls ' + path }]] as const) {
      expect(draftToolDenial(name, args, { stateDir } as never, directory) === undefined).toBe(path === directory)
    }
  }
})

it('queues a fourth distinct download behind active thumbnails and cancels abandoned waiters', async () => {
  const release = Promise.withResolvers<void>()
  const fetch = vi.fn(async () => { await release.promise; return { type: 'image/png' as const, body: png } })
  const proxy = new MediaProxy(signal, fetch)
  const load = (messageId: string, abort = signal) => proxy.fetch({ ...target, messageId }, abort)
  const first = [load('a'), load('b'), load('c')]
  const cancel = new AbortController()
  const dropped = load('d', cancel.signal)
  const fourth = load('e')
  cancel.abort()
  expect(await dropped).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(3)
  release.resolve()
  expect((await Promise.all([...first, fourth])).every(image => image?.body.equals(png))).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('allows only read_image to use the current DSH attachment tree without traversal or links', () => {
  const root = mkdtempSync(join(tmpdir(), 'draft-image-'))
  const home = join(root, '.dsh', 'runtime', 'dsh-home')
  const dir = join(home, 'attachments')
  const file = join(dir, 'image.png')
  const check = (file_path: string, tool = 'read_image') =>
    draftToolDenial(tool, { file_path }, { stateDir: '/test-state' } as never, '/draft')
  vi.stubEnv('DSH_HOME', home)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, png)
    writeFileSync(join(home, '.credentials.yaml'), 'private')
    symlinkSync(join(home, '.credentials.yaml'), join(dir, 'escape.png'))
    expect(check(file)).toBeUndefined()
    expect(check(file, 'read')).toBeTruthy()
    for (const path of [join(home, '.credentials.yaml'), join(dir, 'escape.png'), dir + '/../attachments/image.png',
      join(root, '.dsh', 'other', 'attachments', 'image.png')]) expect(check(path)).toBeTruthy()
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) }
})

it('passes a free slot past duplicate queued keys before the shared download completes', async () => {
  const gates = new Map(['a', 'b', 'c', 'd', 'e'].map(id => [id, Promise.withResolvers<void>()]))
  const started: string[] = []
  const proxy = new MediaProxy(signal, async ({ messageId }) => {
    started.push(messageId)
    await gates.get(messageId)!.promise
    return { type: 'image/png', body: png }
  })
  const loads = ['a', 'b', 'c', 'd', 'd', 'e'].map(messageId => proxy.fetch({ ...target, messageId }, signal))
  try {
    gates.get('a')!.resolve()
    await loads[0]
    gates.get('b')!.resolve()
    await loads[1]
    await new Promise(resolve => setImmediate(resolve))
    expect(started).toEqual(['a', 'b', 'c', 'd', 'e'])
  } finally {
    for (const gate of gates.values()) gate.resolve()
    await Promise.all(loads)
  }
})
