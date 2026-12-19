import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Dws, incoming } from '../src/dingtalk/dws.ts'
import { DingTalk } from '../src/dingtalk/service.ts'
import type { Generate, MemoryInput } from '../src/dingtalk/memory.ts'
import { Store } from '../src/app/store.ts'
import { startRuntime } from './fixtures/host.ts'
import { account, approvalDigest, dm, event, fixture, group, historical, reply, testPanel } from './fixtures/dingtalk.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const open = async (generate?: Generate) => {
  const f = await fixture(generate)
  cleanup.push(f.close)
  return f
}

it('persists raw input before model requests, scopes both streams, and never sends on intake', async () => {
  const generate = vi.fn<Generate>(async task => {
    expect(f.store.db.prepare('SELECT raw FROM dt_message WHERE id=?').get('private')).toMatchObject({
      raw: expect.stringContaining('"message_id":"private"'),
    })
    return task === 'draft' ? { text: 'Original' } : { entries: [] }
  })
  const f = await open(generate)
  f.ingest('private')
  f.ingest('private')
  f.ingest('ordinary-group', { target: group, mention: false })
  f.ingest('own', { own: true })
  f.ingest('mentioned', { target: group })
  await f.service.idle()
  expect(f.dws.stream.mock.calls.map(([, stream]) => stream)).toEqual(['all-direct', 'at-me'])
  expect(f.service.messages(dm.id, account.profile).messages).toEqual([
    expect.objectContaining({ id: 'own', own: true, sender: account.name, displayOnly: true }),
    expect.objectContaining({ id: 'private', own: false }),
  ])
  expect(f.store.db.prepare('SELECT id FROM dt_message WHERE id=?').get('own')).toBeUndefined()
  expect(f.service.messages(group.id, account.profile).messages.map(item => item.id)).toEqual(['mentioned'])
  expect(f.service.pending().count).toBe(2)
  expect(f.store.db.prepare('SELECT count(*) AS count FROM effect').get()).toMatchObject({ count: 0 })
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(generate.mock.calls.map(([kind]) => kind).sort()).toEqual(['draft', 'draft', 'observation', 'observation', 'self_sent'])
})

it('reconnects both streams, backfills with overlap, and deduplicates recovered/live messages per profile', async () => {
  const f = await open()
  f.ingest('dup')
  const start = f.time()
  f.advance(10 * 60_000)
  f.dws.catchUp.mockImplementation(async (_account, _targets, _from, upTo, _signal, received) => {
    received(historical('dup', start))
    received(historical('missing', upTo - 1))
    f.dws.listeners.get('all-direct')!.receive(event('missing', { at: upTo - 1 }))
  })
  f.dws.catchUp.mockClear()
  f.dws.listeners.get('at-me')!.end()
  await vi.waitFor(() => expect(f.dws.catchUp).toHaveBeenCalled())
  const [selected, targets, from, until] = f.dws.catchUp.mock.calls[0]!
  expect(selected.profile).toBe(account.profile)
  expect(targets.map(target => target.id)).toEqual([dm.id])
  expect(from).toBe(start - 120_000)
  expect(until).toBe(f.time())
  expect(f.dws.stream.mock.calls.map(([, kind]) => kind)).toEqual(['all-direct', 'at-me', 'all-direct', 'at-me'])
  expect(f.service.messages(dm.id, account.profile).messages.map(item => item.id)).toEqual(['dup', 'missing'])
  expect(f.dws.send).not.toHaveBeenCalled()
  f.dws.catchUp.mockResolvedValue(undefined)
  f.dws.current = { ...account, userId: 'other', profile: 'corp:other' }
  f.service.refresh()
  await vi.waitFor(() => expect(f.service.status().account?.profile).toBe('corp:other'))
  f.ingest('dup')
  expect(f.service.messages(dm.id, 'corp:other').messages.map(item => item.id)).toEqual(['dup'])
  expect(() => f.service.messages(dm.id, account.profile)).toThrow('conflict')
})

it('atomically claims revisions, retries explicit failures, records a single edited send, and rejects unknown retries across restarts', async () => {
  const f = await open()
  f.ingest('r1')
  await f.service.idle()
  const { id, revision } = f.draft()
  const input = { profile: account.profile, revision, text: '重写\n **literal**' }
  f.dws.send.mockResolvedValueOnce(reply('failed'))
  await expect(f.send(id, input)).resolves.toEqual({ state: 'send_failed' })
  f.dws.send.mockResolvedValueOnce(reply('delivered', 'accepted'))
  const first = f.send(id, input)
  expect(() => f.send(id, input)).toThrow('conflict')
  await expect(first).resolves.toEqual({ state: 'sent' })
  expect(f.dws.send.mock.calls[0]?.[3]).toEqual(f.dws.send.mock.calls[1]?.[3])
  expect(f.dws.send.mock.calls[1]?.slice(2, 3)).toEqual([input.text])
  f.service.ingest(account, { ...historical('accepted', f.time()), message: { ...historical('accepted', f.time()).message, own: true } })
  const sent = f.service.messages(dm.id, account.profile).messages.filter(item => item.own)
  expect(sent).toEqual([expect.objectContaining({ id: 'accepted', text: input.text, draftId: id, edited: true })])
  const jobs = f.store.db.prepare("SELECT input FROM dt_job WHERE kind = 'edited'").all()
  expect(jobs).toHaveLength(1)
  expect(JSON.parse(String(jobs[0]!.input))).toMatchObject({ originalDraft: 'Initial review text', editedText: input.text })
  f.ingest('r2')
  await f.service.idle()
  const unknown = f.draft()
  f.dws.send.mockResolvedValueOnce(reply('unknown'))
  await expect(f.send(unknown.id, { profile: account.profile, revision: unknown.revision })).resolves.toEqual({ state: 'delivery_unknown' })
  await f.service.stop()
  const store = new Store(f.db)
  const second = new DingTalk(store.db, action => store.atomic(action), f.dws, async () => ({}), f.memory, undefined, undefined, undefined, undefined, true, approvalDigest)
  cleanup.push(async () => { await second.stop(); store.close() })
  await second.checkLogin()
  second.start()
  await vi.waitFor(() => expect(second.status().connectionState).toBe('connected'))
  expect(second.messages(dm.id, account.profile).drafts).toContainEqual(expect.objectContaining({ state: 'delivery_unknown' }))
  expect(() => second.approve(unknown.id, 'draft', { profile: account.profile, revision: unknown.revision }, testPanel(second))).toThrow('conflict')
  expect(f.dws.send).toHaveBeenCalledTimes(3)
})

it('requires stale confirmation, rejects stale revisions, and protects a manual send by durable client ID', async () => {
  const f = await open()
  f.ingest('m1')
  await f.service.idle()
  const { id, revision } = f.draft()
  f.advance(1000)
  f.ingest('m2')
  await f.service.idle()
  const input = { profile: account.profile, revision }
  expect(() => f.send(id, input)).toThrow('stale')
  expect(() => f.send(id, { ...input, revision: revision - 1, forceSendIfStale: true })).toThrow('conflict')
  await f.send(id, { ...input, forceSendIfStale: true })
  const manual = { profile: account.profile, text: '(literal) 手发', clientMsgId: 'manual-1234' }
  f.dws.send.mockResolvedValueOnce(reply('unknown'))
  const first = f.manual(dm.id, manual)
  await expect(f.manual(dm.id, manual)).resolves.toEqual({ state: 'sending' })
  await expect(first).resolves.toEqual({ state: 'delivery_unknown' })
  await expect(f.manual(dm.id, manual)).resolves.toEqual({ state: 'delivery_unknown' })
  await expect(f.manual(dm.id, { ...manual, clientMsgId: 'new-window-id' })).resolves.toEqual({ state: 'delivery_unknown' })
  expect(f.dws.send).toHaveBeenCalledTimes(2)
  expect(() => f.manual(dm.id, { ...manual, text: 'replace' })).toThrow('conflict')
})

it('keeps correction ahead of model regeneration, isolates failed memory, and closes with a five-second undo', async () => {
  const generate = vi.fn<Generate>(async (kind, input) => {
    if (kind === 'observation') return { entries: [{ file: 'people', key: 'style', text: 'Observation' }] }
    if (kind === 'correction' && generate.mock.calls.filter(([task]) => task === kind).length === 1) throw new Error('mock memory failure')
    if (kind === 'correction') return { entries: [{ file: 'memory', key: 'style', text: 'Prefer a short answer.' }] }
    return { text: JSON.stringify(input).includes('Prefer a short answer.') ? 'Short answer.' : 'Long draft.' }
  })
  const f = await open(generate)
  f.ingest('initial')
  await f.service.idle()
  const draft = f.draft()
  const correction = f.service.correct(draft.id, account.profile, draft.revision, 'Too wordy. Keep it short.')
  expect(correction.state).toBe('regenerating')
  await f.service.idle()
  expect(f.service.memoryView(dm.id, account.profile).jobs.find(item => item.kind === 'correction')?.state).toBe('failed')
  expect(f.draft().state).toBe('regenerating')
  expect(f.service.retry(correction.jobId!, account.profile)).toEqual({ retried: true })
  await f.service.idle()
  expect(f.draft()).toMatchObject({ revision: draft.revision + 1, state: 'pending_review', text: 'Short answer.',
    memory: { sources: ['MEMORY.md'] } })
  const next = f.draft()
  const dismissed = f.service.dismiss(next.id, account.profile, next.revision)
  expect(dismissed.expiresAt - f.time()).toBe(5000)
  expect(f.service.messages(dm.id, account.profile).drafts).toEqual([])
  f.advance(4999)
  const restored = f.service.restore(next.id, account.profile, dismissed.revision)
  expect(restored).toMatchObject({ text: next.text, state: 'pending_review' })
  const again = f.service.dismiss(restored.id, account.profile, restored.revision)
  f.advance(5000)
  expect(() => f.service.restore(restored.id, account.profile, again.revision)).toThrow('undo_expired')
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(f.service.memoryView(dm.id, account.profile).jobs.filter(item => item.kind === 'correction')).toHaveLength(1)
})

function shMockCli(register = true) {
  const directory = mkdtempSync(join(tmpdir(), 'dws-sh-'))
  const close = () => rmSync(directory, { recursive: true, force: true })
  if (register) cleanup.push(close)
  const executable = join(directory, 'dws')
  const script = `#!/bin/sh
SEP=$(printf '\\037')
get_flag() {
  want="$1"; shift
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "$want" ]; then printf '%s' "$2"; return 0; fi
    shift
  done
}
log_line() {
  rec="$1"; shift
  for a in "$@"; do rec="\${rec}\${SEP}\${a}"; done
  printf '%s\\036' "$rec" >> calls.log
}
print_file() {
  IFS= read -r line < "$1"
  printf '%s\\n' "$line"
}
case " $* " in
  *" listen-im "*|*" +listen-im "*)
    kind=$(get_flag --kind "$@")
    log_line "STREAM\${SEP}$$" "$@"
    echo "invalid NDJSON"
    ev="user_im_message_receive_at"
    [ "$kind" = "all-direct" ] && ev="user_im_message_receive_o2o_all"
    now_ms="$(date +%s)000"
    printf '{"type":"%s","conversation_id":"%s","message_id":"%s","sender":"Alice","sender_open_dingtalk_id":"D-alice","content":"mock","timestamp":%s}\\n' "$ev" "$kind" "$kind" "$now_ms"
    echo "[event] ready event_count=1" >&2
    sleep 30 &
    sp=$!
    trap 'kill $sp 2>/dev/null; printf "ENDED%s%s\\036" "$SEP" "$kind" >> calls.log; exit 0' TERM INT
    wait $sp
    exit 0 ;;
  *" --wait-delivery "*)
    body=$(cat; printf x); body=\${body%x}
    rec="SEND"
    for a in "$@"; do rec="\${rec}\${SEP}\${a}"; done
    printf '%s\\035%s\\036' "$rec" "$body" >> calls.log
    if [ "$body" = "unknown" ]; then
      echo '{"data":{"deliveryStatus":"unknown","openMessageId":"maybe"}}'
      exit 8
    elif [ "$body" = "failed" ]; then
      echo '{"error":{"execution_started":false}}' >&2
      exit 8
    else
      key=$(get_flag --idempotency-key "$@")
      printf '{"ok":true,"data":{"deliveryStatus":"delivered","openMessageId":"receipt","idempotencyKey":"%s"}}\\n' "$key"
      exit 0
    fi ;;
esac
log_line CALL "$@"
case " $* " in
  *" profile "*)
    echo '{"currentProfile":"corp:me","profiles":[{"profile":"corp:me","userId":"me","userName":"Operator","openDingTalkId":"D-self","isCurrent":true},{"profile":"corp:other","userId":"other","openDingTalkId":"D-other"}]}' ;;
  *" status "*)
    echo '{"authenticated":true,"token_valid":true}' ;;
  *" get-self "*)
    if [ -f self.json ]; then print_file self.json
    else
      prof=$(get_flag --profile "$@")
      uid=\${prof#*:}
      oid="D-other"; [ "$uid" = "me" ] && oid="D-self"
      printf '{"result":[{"orgEmployeeModel":{"corpId":"corp","userId":"%s","openDingTalkId":"%s","orgName":"Fixture org"}}]}\\n' "$uid" "$oid"
    fi ;;
  *" list-mentions "*)
    echo '{"complete":true,"result":{"conversationMessagesList":[{"singleChat":false,"openConversationId":"group-1","messages":[{"openMessageId":"mention","senderOpenDingTalkId":"D-alice","timestamp":1767225601000,"threadId":"topic","content":"mention"}]}]}}' ;;
  *" +recent-conversations "*)
    echo '{"complete":true,"conversations":[]}' ;;
  *" +chat-list "*)
    if [ -f directory.json ]; then print_file directory.json; else echo '{"chats":[],"hasMore":false}'; fi ;;
  *" +conversation-info "*)
    if [ -f conversationInfo.json ]; then print_file conversationInfo.json
    else
      grp=$(get_flag --group "$@")
      printf '{"result":{"conversationInfo":{"openConversationId":"%s","singleChat":false,"title":"Mock group name","memberCount":4,"muted":true}}}\\n' "$grp"
    fi ;;
  *" +chat-messages "*|*" message list "*)
    case " $* " in
      *" --start "*)
        echo '{"complete":true,"messages":[{"messageId":"history","conversationId":"direct-1","senderId":"D-alice","createTime":"2026-01-01T00:00:01Z","text":"from other"},{"messageId":"outside","conversationId":"group-1","senderId":"D-alice","createTime":"2026-01-01T00:00:01Z","text":"no mention"}]}' ;;
      *)
        if [ -f displayHistory.json ]; then print_file displayHistory.json
        else echo '{"complete":true,"messages":[{"messageId":"history","conversationId":"direct-1","senderId":"D-alice","createTime":"2026-01-01T00:00:01Z","text":"from other"},{"messageId":"outside","conversationId":"group-1","senderId":"D-alice","createTime":"2026-01-01T00:00:01Z","text":"no mention"}]}'
        fi ;;
    esac ;;
  *" +thread-replies "*)
    echo '{"complete":true,"replies":[{"messageId":"mention","senderId":"D-alice","atUserIds":["me"],"createTime":"2026-01-01T00:00:01Z","text":"thread"}]}' ;;
  *) exit 2 ;;
esac
`
  writeFileSync(executable, script, { mode: 0o700 })
  const setJson = (name: string, value: unknown) => writeFileSync(join(directory, `${name}.json`), JSON.stringify(value) + '\n')
  const calls = (cwd = directory) => readFileSync(join(cwd, 'calls.log'), 'utf8').split('\x1e').filter(Boolean).map(rec => {
    const [head, body] = rec.split('\x1d')
    const parts = head!.split('\x1f')
    const tag = parts[0]
    if (tag === 'ENDED') return { ended: parts[1] }
    if (tag === 'STREAM') return { pid: Number(parts[1]), args: parts.slice(2) }
    if (tag === 'SEND') return { args: parts.slice(1), body: body ?? '' }
    return { args: parts.slice(1) }
  }) as { args?: string[]; body?: string; ended?: string; pid?: number }[]
  return { directory, executable, setJson, calls, close }
}

function mockCli(register = true) {
  const directory = mkdtempSync(join(tmpdir(), 'dws-mock-'))
  const close = () => rmSync(directory, { recursive: true, force: true })
  if (register) cleanup.push(close)
  const executable = join(directory, 'dws')
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs")',
    'const args = process.argv.slice(2)',
    'const has = flag => args.includes(flag)',
    'const get = flag => has(flag) ? args[args.indexOf(flag) + 1] : undefined',
    'const print = value => console.log(JSON.stringify(value))',
    'const timeline = fs.existsSync("timeline.json") ? JSON.parse(fs.readFileSync("timeline.json", "utf8")) : null',
    'const inWindow = row => Date.parse(get("--start")) <= row.createTime && row.createTime < Date.parse(get("--end"))',
    'const log = value => fs.appendFileSync("calls.jsonl", JSON.stringify(value) + "\\n")',
    "if (has('listen-im') || has('+listen-im')) {",
    "  const close = () => { log({ ended: get('--kind') }); process.exit(0) }",
    "  process.on('SIGTERM', close); process.stdin.on('end', close); process.stdin.resume()",
    '  log({ args, pid: process.pid }); console.log("invalid NDJSON");',
    "  const kind = get('--kind')",
    '  if (timeline) (timeline.streams?.[kind] || []).forEach(print);',
    "  else print({ type: kind === 'all-direct' ? 'user_im_message_receive_o2o_all' : 'user_im_message_receive_at', conversation_id: kind, message_id: kind, sender: 'Alice', sender_open_dingtalk_id: 'D-alice', content: 'mock', timestamp: Date.now() })",
    '  console.error("[event] ready event_count=1"); setInterval(() => {}, 1000);',
    '} else if (has("--wait-delivery")) {',
    '  const body = fs.readFileSync(0, "utf8"); log({ args, body });',
    '  if (body === "unknown") { print({ data: { deliveryStatus: "unknown", openMessageId: "maybe" } }); process.exitCode = 8 }',
    '  else if (body === "failed") { console.error(JSON.stringify({ error: { execution_started: false } })); process.exitCode = 8 }',
    "  else print({ ok: true, data: { deliveryStatus: 'delivered', openMessageId: 'receipt', idempotencyKey: get('--idempotency-key') } });",
    '} else {',
    '  log({ args });',
    "  if (has('profile')) print({ currentProfile: 'corp:me', profiles: [{ profile: 'corp:me', userId: 'me', userName: 'Operator', openDingTalkId: 'D-self', isCurrent: true }, { profile: 'corp:other', userId: 'other', openDingTalkId: 'D-other' }] });",
    "  else if (has('status')) print({ authenticated: true, token_valid: true });",
    "  else if (has('get-self')) { const userId = get('--profile').split(':')[1]; print(timeline?.self ?? { result: [{ orgEmployeeModel: { corpId: 'corp', userId, openDingTalkId: userId === 'me' ? 'D-self' : 'D-other', orgName: 'Fixture org' } }] }); }",
    "  else if (timeline && has('list-mentions')) print({ complete: true, result: { conversationMessagesList: (timeline.mentions || []).map(group => ({ ...group, messages: group.messages.filter(inWindow) })) } });",
    "  else if (has('list-mentions')) print({ complete: true, result: { conversationMessagesList: [{ singleChat: false, openConversationId: 'group-1', messages: [{ openMessageId: 'mention', senderOpenDingTalkId: 'D-alice', timestamp: 1767225601000, threadId: 'topic', content: 'mention' }] }] } });",
    "  else if (has('+recent-conversations')) print({ complete: true, conversations: [] });",
    "  else if (has('+chat-list')) print(timeline?.directory || { chats: [], hasMore: false });",
    "  else if (has('+conversation-info')) print(timeline?.conversationInfo ?? { result: { conversationInfo: { openConversationId: get('--group'), singleChat: false, title: 'Mock group name', memberCount: 4, muted: true } } });",
    "  else if ((has('+chat-messages') || has('message') && has('list')) && !has('--start') && timeline?.displayHistory) print(timeline.displayHistory);",
    "  else if (timeline && has('+chat-messages')) print({ complete: true, messages: (timeline.history[get('--group') || get('--open-dingtalk-id')] || []).filter(inWindow) });",
    "  else if (timeline && has('+thread-replies')) {",
    "    const page = timeline.replies[get('--thread-id')]?.[get('--page-token') || 'first'] || { complete: true, replies: [] };",
    "    const cursor = get('--time') ? Date.parse(get('--time')) : Number(get('--page-token'));",
    "    print({ ...page, replies: page.replies.filter(row => row.createTime < cursor) });",
    '  }',
    "  else if (has('+chat-messages')) print({ complete: true, messages: [ { messageId: 'history', conversationId: 'direct-1', senderId: 'D-alice', createTime: '2026-01-01T00:00:01Z', text: 'from other' }, { messageId: 'outside', conversationId: 'group-1', senderId: 'D-alice', createTime: '2026-01-01T00:00:01Z', text: 'no mention' } ] });",
    "  else if (has('+thread-replies')) print({ complete: true, replies: [{ messageId: 'mention', senderId: 'D-alice', atUserIds: ['me'], createTime: '2026-01-01T00:00:01Z', text: 'thread' }] });",
    '  else process.exitCode = 2;',
    '}',
  ].join('\n')
  writeFileSync(executable, script, { mode: 0o700 })
  const calls = (cwd = directory) => readFileSync(join(cwd, 'calls.jsonl'), 'utf8').trim().split('\n').map(line =>
    JSON.parse(line) as { args?: string[]; body?: string; ended?: string; pid?: number })
  return { directory, executable, calls, close }
}

it.concurrent('rejects empty direct and group send targets before starting any DWS subprocess', async () => {
  const cli = shMockCli(false)
  try {
    const dws = new Dws(cli.executable, cli.directory, new AbortController().signal)
    for (const peerId of [undefined, '', ' \t\u00a0']) {
      await expect(dws.send(account, { ...dm, peerId }, 'Mock direct', 'blank-dm')).resolves.toEqual({ state: 'failed' })
    }
    await expect(dws.send(account, { ...dm, peerId: undefined }, 'Mock quote', 'blank-reference', ' \t')).resolves.toEqual({ state: 'failed' })
    await expect(dws.send(account, { ...group, id: ' ' }, 'Mock group', 'blank-group')).resolves.toEqual({ state: 'failed' })
    expect(existsSync(join(cli.directory, 'calls.log'))).toBe(false)
    await expect(dws.send(account, { ...dm, peerId: undefined }, 'Mock quote', 'valid-reference', 'reference')).resolves.toEqual({ state: 'delivered', id: 'receipt' })
    expect(cli.calls()).toEqual([{ args: expect.arrayContaining(['+messages-reply', '--message-id', 'reference']), body: 'Mock quote' }])
    expect(cli.calls()[0]?.args).not.toContain('--open-dingtalk-id')
  } finally { cli.close() }
})

it.concurrent('uses stable argument arrays, stderr ready, flattened NDJSON, SIGTERM, scoped history, and plain-text send and reply', async () => {
  const cli = shMockCli(false)
  const controller = new AbortController()
  const listener = new AbortController()
  try {
    const dws = new Dws(cli.executable, cli.directory, controller.signal, 'corp:me')
    const ready = vi.fn(), receive = vi.fn()
    const selected = await dws.account()
    expect(selected).toMatchObject({ loggedIn: true, account: { profile: 'corp:me' } })
    const active = new Dws(cli.executable, cli.directory, controller.signal)
    await expect(active.account()).resolves.toMatchObject({ account: { profile: 'corp:me' } })
    const chosen = new Dws(cli.executable, cli.directory, controller.signal, 'corp:other')
    await expect(chosen.account()).resolves.toMatchObject({ account: { profile: 'corp:other' } })
    const streams = [dws.stream(account, 'all-direct', listener.signal, ready, receive), dws.stream(account, 'at-me', listener.signal, ready, receive)]
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2))
    expect(ready).toHaveBeenCalledTimes(2)
    listener.abort()
    await Promise.all(streams)
    expect(cli.calls().flatMap(value => value.ended ?? [])).toEqual(expect.arrayContaining(['all-direct', 'at-me']))
    const from = Date.parse('2026-01-01T00:00:00Z')
    const collected: string[] = []
    await dws.catchUp(account, [{ ...dm, threads: [] }, { ...group, threads: ['topic'] }], from, from + 60_000,
      controller.signal, item => collected.push(item.message.id))
    expect(collected).toEqual(['mention', 'history', 'mention'])
    const text = '--literal \n AI拟稿 remains only when actually typed by the user'
    await expect(dws.send(account, dm, text, 'key1')).resolves.toEqual({ state: 'delivered', id: 'receipt' })
    await expect(dws.send(account, group, 'failed', 'key2')).resolves.toEqual({ state: 'failed' })
    await expect(dws.send(account, group, 'unknown', 'key3', 'reference')).resolves.toEqual({ state: 'unknown', id: 'maybe' })
    await expect(dws.send(account, dm, 'quote', 'key4', 'ref-dm')).resolves.toEqual({ state: 'delivered', id: 'receipt' })
    const calls = cli.calls()
    expect(calls).toContainEqual({ args: ['--profile', 'corp:me', 'auth', 'status', '--readonly', '-f', 'json'] })
    expect(calls.some(call => call.args?.includes('+thread-replies'))).toBe(true)
    expect(calls.some(call => call.args?.includes('+chat-messages'))).toBe(true)
    const sends = calls.filter(call => call.body !== undefined)
    expect(sends).toMatchObject([
      { args: expect.arrayContaining(['--as', 'user', '--open-dingtalk-id', 'D-alice', '--msg-type', 'text', '--body-stdin', '--ai-tag=false', '--wait-delivery', '--idempotency-key', 'key1']), body: text },
      { args: expect.arrayContaining(['--group', group.id, '+messages-send']), body: 'failed' },
      { args: expect.arrayContaining(['--group', group.id, '+messages-reply', '--message-id', 'reference']), body: 'unknown' },
      { args: expect.arrayContaining(['+messages-reply', '--message-id', 'ref-dm', '--wait-delivery']), body: 'quote' },
    ])
    expect(sends.every(call => call.args?.[0] === '--profile' && call.args[1] === 'corp:me')).toBe(true)
  } finally { listener.abort(); controller.abort(); cli.close() }
})

it.concurrent('recovers a scoped thread reply through the real dws adapter after a stream exits, across the exact overlap window', async () => {
  const cli = mockCli(false)
  const stop = new AbortController()
  const start = Date.parse('2026-01-01T00:00:00Z')
  const oldest = start - 120_000
  let now = start
  const saveTimeline = (value: object) => writeFileSync(join(cli.directory, 'timeline.json'), JSON.stringify(value))
  const initial = {
    'all-direct': [event('direct-overlap', { at: start })],
    'at-me': [{ ...event('thread-root', { target: group, at: start }), thread_id: 'seeded-topic' }],
  }
  saveTimeline({ streams: initial, history: {}, replies: {} })
  const store = new Store(join(cli.directory, 'reconnect.sqlite'))
  const dws = new Dws(cli.executable, cli.directory, stop.signal)
  const service = new DingTalk(store.db, action => store.atomic(action), dws,
    async kind => kind === 'draft' ? { text: 'Draft' } : { entries: [] }, join(cli.directory, 'memory'), () => now, 20)
  try {
    service.start()
    await vi.waitFor(() => {
      expect(service.pending().count).toBe(2)
      expect(service.status().historyIncomplete).toBe(false)
    }, { timeout: 5000 })
    const historyRow = (id: string, at: number, target: typeof dm | typeof group, mentioned = false) => ({
      messageId: id, conversationId: target.id, senderId: 'D-alice', createTime: at, text: id,
      ...(mentioned ? { atUserIds: [account.userId] } : {}),
    })
    now += 10 * 60_000
    saveTimeline({
      streams: { ...initial, 'at-me': [...initial['at-me'], event('thread-live-duplicate', { at: now - 1, target: group })] },
      history: { [dm.peerId]: [historyRow('too-early', oldest - 1, dm), historyRow('boundary', oldest, dm),
        historyRow('direct-overlap', start, dm), historyRow('ready-boundary', now, dm), historyRow('too-late', now + 1, dm)] },
      replies: { 'seeded-topic': {
        first: { hasMore: true, complete: false, nextPage: { nextCursor: now - 1 },
          replies: [historyRow('thread-live-duplicate', now - 1, group, true)] },
        [now - 1]: { complete: true, replies: [historyRow('thread-missed', now - 2, group, true),
          historyRow('thread-for-other-user', now - 3, group)] },
      } },
    })
    const oldMentionPid = cli.calls().find(call => call.args?.includes('+listen-im') && call.args.includes('at-me'))?.pid
    expect(oldMentionPid).toBeTypeOf('number')
    process.kill(oldMentionPid!, 'SIGTERM')
    await vi.waitFor(() => {
      const calls = cli.calls()
      expect(calls.filter(call => call.args?.includes('+listen-im')).map(call => call.args!.find(arg => arg === 'all-direct' || arg === 'at-me'))!.sort())
        .toEqual(['all-direct', 'all-direct', 'at-me', 'at-me'])
      expect(calls.flatMap(call => call.ended ?? [])).toEqual(expect.arrayContaining(['all-direct', 'at-me']))
      expect(calls.findLast(call => call.args?.includes('+chat-messages') && call.args.includes(dm.peerId))?.args).toEqual(
        expect.arrayContaining(['--profile', account.profile, '--start', new Date(oldest).toISOString(), '--end', new Date(now + 1).toISOString()]))
      expect(calls.findLast(call => call.args?.includes('+thread-replies') && call.args.includes('--time'))?.args).toEqual(
        expect.arrayContaining(['--profile', account.profile, '--group', group.id, '--thread-id', 'seeded-topic', '--time', new Date(now + 1).toISOString()]))
      expect(calls.findLast(call => call.args?.includes('--page-token'))?.args).toEqual(
        expect.arrayContaining(['+thread-replies', '--thread-id', 'seeded-topic', '--page-token', String(now - 1)]))
      const archived = service.messages(group.id, account.profile).messages
      expect(archived.map(message => message.id)).toEqual(['thread-root', 'thread-missed', 'thread-live-duplicate'])
      expect(archived.find(message => message.id === 'thread-missed')?.threadId).toBe('seeded-topic')
      expect(service.messages(dm.id, account.profile).messages.map(message => message.id)).toEqual(['boundary', 'direct-overlap', 'ready-boundary'])
      expect(calls.some(call => call.args?.includes('--wait-delivery'))).toBe(false)
    }, { timeout: 6000 })
  } finally { stop.abort(); await service.stop(); store.close(); cli.close() }
}, 15_000)

it.concurrent('archives both edges of adjacent closed history slices from the half-open DWS adapter without duplicate IDs', async () => {
  const cli = mockCli(false)
  const f = await fixture()
  try {
    const signal = new AbortController().signal
    const dws = new Dws(cli.executable, cli.directory, signal)
    const readyAt = f.time()
    const targets = [{ ...dm, threads: [] }, { ...group, threads: ['boundary-thread'] }]
    const aroundBoundary = (prefix: string, target: typeof dm | typeof group) => [-1, 0, 1].map(offset => ({
      messageId: `${prefix}:${offset}`, conversationId: target.id, senderId: dm.peerId, createTime: readyAt + offset, text: 'Synthetic history',
      ...(prefix === 'thread' ? { atUserIds: [account.userId] } : {}),
    }))
    writeFileSync(join(cli.directory, 'timeline.json'), JSON.stringify({
      history: { [dm.peerId]: aroundBoundary('direct', dm) },
      mentions: [{ singleChat: false, openConversationId: group.id, messages: aroundBoundary('mention', group) }],
      replies: { 'boundary-thread': { first: { complete: true, replies: aroundBoundary('thread', group) } } },
    }))
    const collect = (from: number, until: number) => dws.catchUp(account, targets, from, until, signal, item => f.service.ingest(account, item))
    const ids = (target: typeof dm | typeof group) => f.service.messages(target.id, account.profile).messages.map(message => message.id)

    await collect(readyAt - 1, readyAt)
    expect(ids(dm)).toEqual(['direct:-1', 'direct:0'])
    expect(ids(group)).toEqual(['mention:-1', 'thread:-1', 'mention:0', 'thread:0'])
    await collect(readyAt, readyAt + 1)
    expect(ids(dm)).toEqual(['direct:-1', 'direct:0', 'direct:1'])
    expect(ids(group)).toEqual(['mention:-1', 'thread:-1', 'mention:0', 'thread:0', 'mention:1', 'thread:1'])
    expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM dt_message').get()).toEqual({ count: 9 })
  } finally { await f.close(); cli.close() }
})

it.concurrent('starts a runtime, both streams, and its ordinary effects without a GitHub repository or push account', async () => {
  const cli = shMockCli(false)
  const host = await startRuntime(store => {
    store.saveSettings({ ...store.settings(), sources: {} })
  }, { cli: cli.executable, memoryDir: join(cli.directory, 'memory') })
  try {
    const { runtime } = host
    expect(runtime.configured()).toBe(true)
    expect(runtime.deployment.github).toBeUndefined()
    expect(runtime.health.runtime?.state).toBe('ready')
    runtime.effects.enqueue('notice', 'mock-check', { value: { from: 'test' }, summary: 'mock' })
    await runtime.effects.idle('notice')
    expect(runtime.effects.pending('notice', 'mock-check')).toBe(false)
    await vi.waitFor(() => expect(runtime.dingtalk.status().connectionState).toBe('connected'), { timeout: 6000 })
    await vi.waitFor(() => expect(runtime.dingtalk.pending().count).toBe(2), { timeout: 3000 })
    await vi.waitFor(async () => {
      expect((await host.api('GET', 'dingtalk/conversations')).body).toMatchObject({ profile: account.profile,
        items: expect.arrayContaining([expect.objectContaining({ id: 'at-me', title: 'Mock group name', members: 4, muted: true })]) })
    }, { timeout: 3000 })
    const profile = encodeURIComponent(account.profile)
    const chat = await host.api('GET', `dingtalk/conversations/all-direct/messages?profile=${profile}`)
    const [draft] = chat.body.drafts as { id: string; revision: number }[]
    expect(await host.api('POST', `dingtalk/drafts/${draft!.id}/send`, { profile: account.profile, revision: draft!.revision + 1 }))
      .toMatchObject({ status: 403, body: { dingtalkCode: 'approval_required' } })
    expect(cli.calls(host.directory).filter(call => call.args?.includes('+listen-im'))).toHaveLength(2)
    expect(cli.calls(host.directory).filter(call => call.body)).toEqual([])
  } finally { await host.stop(); cli.close() }
}, 12_000)

const historyState = (f: Awaited<ReturnType<typeof fixture>>) => f.store.db.prepare(
  'SELECT checkpoint, catchupStart FROM dt_profile WHERE profile=?').get(account.profile)

it('initializes and refreshes a profile directory without marking unread or seeding catch-up targets', async () => {
  const directory = (updatedAt: number) => [{ ...group, updatedAt }, { ...dm, updatedAt }]
  const f = await fixture(undefined, mock => mock.directory.mockResolvedValue(directory(Date.now())))
  cleanup.push(f.close)
  expect(f.dws.directory).toHaveBeenCalledTimes(1)
  expect(f.service.conversations().items).toEqual(expect.arrayContaining([
    expect.objectContaining({ ...dm, unreadCount: 0, pinned: false }),
    expect.objectContaining({ id: group.id, unreadCount: 0 }),
  ]))
  expect(f.dws.catchUp.mock.calls[0]?.[1]).toEqual([])
  f.ingest('unread')
  await f.service.idle()
  f.service.mark(dm.id, account.profile, true, false)
  const checkpoint = historyState(f)
  f.dws.directory.mockResolvedValue([{ ...dm, title: 'Updated direct name', updatedAt: f.time() }])
  await expect(f.service.refreshDirectory(account.profile)).resolves.toEqual({ count: 1 })
  expect(f.service.conversations().items).toHaveLength(2)
  expect(f.service.conversations().items[0]).toMatchObject({ ...dm, title: 'Updated direct name', unreadCount: 1, pinned: true })
  expect(historyState(f)).toEqual(checkpoint)
  expect(() => f.service.refreshDirectory('corp:other')).toThrow('conflict')
  expect(f.dws.directory).toHaveBeenCalledTimes(2)
  f.dws.current = { ...account, profile: 'corp:other', userId: 'other' }
  f.dws.directory.mockResolvedValue([])
  f.service.refresh()
  await vi.waitFor(() => expect(f.service.status()).toMatchObject({ directoryState: 'ready', connectionState: 'connected' }))
  expect(f.service.conversations()).toEqual({ profile: 'corp:other', items: [] })
})

it('uses bounded DWS directory pages and a single bounded display-history query in the exact profile', async () => {
  const cli = shMockCli()
  const f = await open()
  const signal = new AbortController().signal
  const dws = new Dws(cli.executable, cli.directory, signal)
  const direct = { openConversationId: dm.id, conversationType: 'direct', name: dm.title, peerOpenDingTalkId: dm.peerId }
  const row = (n: number) => ({ openConversationId: `group-${n}`, conversationType: 'group' })
  const display = Array.from({ length: 34 }, (_, n) => ({
    messageId: `display-${n}`, conversationId: group.id, senderId: 'D-other', createTime: f.time(), text: 'Mock display',
  }))
  cli.setJson('directory', { chats: [direct, direct, ...Array.from({ length: 31 }, (_, n) => row(n))],
    pagesFetched: 2, hasMore: true, nextCursor: 45, truncatedByPageLimit: true })
  cli.setJson('displayHistory', { messages: [{ ...display[0], conversationId: dm.id }, ...display], hasMore: true })
  const entries = await dws.directory(account, signal)
  expect(entries).toHaveLength(30)
  expect(entries[0]).toMatchObject(dm)
  expect(new Set(entries.map(entry => entry.id)).size).toBe(30)
  const messages = await dws.recentMessages(account, group, signal)
  expect(messages).toHaveLength(29)
  expect(messages[0]).toMatchObject({ id: 'display-0', mentioned: false })
  const calls = cli.calls().map(call => call.args!)
  expect(calls).toEqual([
    ['--profile', account.profile, 'chat', '+chat-list', '--types', 'group,p2p', '--page-size', '15', '--page-all', '--page-limit', '2', '--sort', 'active_time', '-f', 'json'],
    ['--profile', account.profile, 'chat', 'message', 'list', '--conversation-id', group.id, '--limit', '30', '-f', 'json'],
  ])
})

it('opens display history without side effects and admits the same later stream event once', async () => {
  const generate = vi.fn<Generate>(async task => task === 'draft' ? { text: 'Mock draft' } : { entries: [] })
  const f = await fixture(generate, mock => mock.directory.mockResolvedValue([{ ...group, updatedAt: Date.now() }]))
  cleanup.push(f.close)
  const checkpoint = historyState(f)
  const item = { ...historical('same-id', f.time() - 1000).message, conversation: group.id, text: 'Display copy' }
  f.dws.recentMessages.mockResolvedValue([item, { ...item, id: 'regular-group-message', at: f.time() }])
  await expect(f.service.refreshHistory(group.id, account.profile, true)).resolves.toEqual({ count: 2 })
  await expect(f.service.refreshHistory(group.id, account.profile, true)).resolves.toEqual({ count: 0 })
  await expect(f.service.refreshHistory(group.id, account.profile)).resolves.toEqual({ count: 2 })
  expect(f.dws.recentMessages).toHaveBeenCalledTimes(2)
  expect(f.service.messages(group.id, account.profile)).toMatchObject({
    messages: [{ ...item, displayOnly: true }, { id: 'regular-group-message', displayOnly: true }], drafts: [],
  })
  expect(f.service.conversations().items[0]).toMatchObject({ unreadCount: 0, hasMentionMe: false })
  expect(historyState(f)).toEqual(checkpoint)
  expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM dt_message').get()).toEqual({ count: 0 })
  expect(generate).not.toHaveBeenCalled()
  expect(f.dws.send).not.toHaveBeenCalled()
  f.dws.recentMessages.mockRejectedValueOnce(new Error('mock network error'))
  await expect(f.service.refreshHistory(group.id, account.profile)).rejects.toThrow('offline')
  expect(f.service.messages(group.id, account.profile).manualSends).toEqual([])
  f.advance(1000)
  f.ingest(item.id, { target: group, text: 'Authoritative live copy' })
  f.ingest(item.id, { target: group, text: 'Authoritative live copy' })
  await f.service.idle()
  expect(f.service.messages(group.id, account.profile)).toMatchObject({
    messages: [{ id: 'regular-group-message' }, { id: item.id, text: 'Authoritative live copy', mentioned: true }],
    drafts: [{ replyTo: item.id }],
  })
  expect(f.service.conversations().items[0]).toMatchObject({ unreadCount: 1, hasMentionMe: true })
  expect(generate.mock.calls.map(([kind]) => kind).sort()).toEqual(['draft', 'observation'])
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('paginates cached display messages across the legacy archive cursor and keeps the boundary after promotion', async () => {
  const f = await fixture(undefined, mock => mock.directory.mockResolvedValue([{ ...dm, updatedAt: Date.now() }]))
  cleanup.push(f.close)
  const at = f.time() - 10_000
  for (let page = 0; page < 3; page++) {
    f.dws.recentMessages.mockResolvedValue(Array.from({ length: 25 }, (_, n) => {
      const index = page * 25 + n
      return historical(`page-${index}`, at + index).message
    }))
    await f.service.refreshHistory(dm.id, account.profile)
  }
  f.ingest('latest-archive')
  const latest = f.service.messages(dm.id, account.profile)
  expect(latest.messages).toHaveLength(60)
  expect(latest.messages[0]).toMatchObject({ id: 'page-16', displayOnly: true })
  expect(latest.messages.at(-1)?.id).toBe('latest-archive')
  expect(latest.earlierCursor).toBeLessThan(0)
  f.ingest('page-16', { at: at + 16 })
  const earlier = f.service.messages(dm.id, account.profile, latest.earlierCursor!)
  expect(earlier.messages.map(message => message.id)).toEqual(Array.from({ length: 16 }, (_, n) => `page-${n}`))
  expect(earlier.earlierCursor).toBeNull()
})

it('records the first stream start and backfills the 30-second dual-ready gap before advancing the checkpoint', async () => {
  let readySecond: (() => void) | undefined
  const releaseHistory = Promise.withResolvers<void>()
  const f = await fixture(undefined, mock => {
    const stream = mock.stream.getMockImplementation()!
    mock.stream.mockImplementation((account, kind, signal, ready, receive, lost) =>
      stream(account, kind, signal, () => { if (kind === 'at-me') readySecond = ready; else ready() }, receive, lost))
    mock.catchUp.mockImplementation(async (_account, _targets, from, until, _signal, emit) => {
      emit(historical('recovered-in-gap', from + 130_000))
      emit(historical('seen-live', until - 1))
      await releaseHistory.promise
    })
  }, false)
  cleanup.push(f.close)
  try {
    await vi.waitFor(() => expect(readySecond).toBeDefined())
    const start = f.time()
    expect(historyState(f)).toMatchObject({ checkpoint: null, catchupStart: start })
    f.advance(30_000)
    f.ingest('seen-live', { at: f.time() - 1 })
    readySecond!()
    await vi.waitFor(() => expect(f.dws.catchUp).toHaveBeenCalledTimes(1))
    expect(f.dws.catchUp.mock.calls[0]?.slice(2, 4)).toEqual([start - 120_000, start + 30_000])
    expect(f.service.messages(dm.id, account.profile).messages.map(item => item.id)).toEqual(['recovered-in-gap', 'seen-live'])
    expect(historyState(f)).toMatchObject({ checkpoint: null, catchupStart: start })
    releaseHistory.resolve()
    await vi.waitFor(() => expect(historyState(f)).toMatchObject({ checkpoint: start + 30_000, catchupStart: null }))
  } finally { releaseHistory.resolve() }
})

it('advances checkpoints for healthy live messages and holds the boundary after stream loss or catch-up failure', async () => {
  const f = await open()
  const endRecovery = Promise.withResolvers<void>()
  try {
    f.advance(12_000)
    f.ingest('live')
    const live = f.time()
    expect(historyState(f)).toMatchObject({ checkpoint: live })
    f.advance(300_000)
    const healthyStream = f.dws.listeners.get('all-direct')!
    f.dws.catchUp.mockClear()
    f.dws.catchUp.mockRejectedValueOnce(new Error('mock missed history'))
    f.dws.catchUp.mockImplementation(async (_account, _targets, _from, until, _signal, emit) => {
      await endRecovery.promise
      emit(historical('gap', until - 1))
    })
    f.dws.listeners.get('at-me')!.end()
    healthyStream.receive(event('after-other-stream-ended', { at: f.time() }))
    expect(historyState(f)).toMatchObject({ checkpoint: live })
    await vi.waitFor(() => expect(f.service.status()).toMatchObject({ reason: 'catchup_failed', historyIncomplete: true }))
    f.advance(4000)
    f.ingest('received-during-degradation')
    await f.service.idle()
    const review = f.draft()
    expect(() => f.service.approve(review.id, 'draft', { profile: account.profile, revision: review.revision }, f.auth)).toThrow('stale')
    expect(historyState(f)).toMatchObject({ checkpoint: live })
    expect(f.dws.catchUp.mock.calls[0]?.[2]).toBe(live - 120_000)
    endRecovery.resolve()
    await vi.waitFor(() => expect(f.service.status()).toMatchObject({ reason: undefined, historyIncomplete: false }))
    expect(historyState(f)).toMatchObject({ checkpoint: f.time() })
    expect(f.service.messages(dm.id, account.profile).messages.map(item => item.id)).toEqual(['live', 'gap', 'received-during-degradation'])
  } finally { endRecovery.resolve() }
})

it('observes a late source with its real author, reply and chronological nearby messages beyond the latest 24', async () => {
  const observations: MemoryInput[] = []
  const f = await open(async (kind, value) => {
    if (kind === 'observation') observations.push(value as MemoryInput)
    return kind === 'draft' ? { text: 'Mock review' } : { entries: [] }
  })
  const start = f.time() - 900_000
  f.ingest('near-before', { target: group, at: start - 1000 })
  f.ingest('near-after', { target: group, at: start + 1000 })
  for (let index = 0; index < 31; index++) f.ingest(`recent-${index}`, { target: group, at: start + 10_000 + index * 1000 })
  const value = { ...historical('late-source', start), conversation: group, message: {
    ...historical('late-source', start).message, conversation: group.id, sender: 'Ada', senderId: 'D-ada',
    mentioned: true, text: 'The older decision was to ship Friday.', replyTo: 'near-before',
  } }
  f.service.ingest(account, value)
  await f.service.idle()
  const old = observations.find(input => input.sourceId === 'late-source')
  expect(old?.source).toMatchObject({ id: 'late-source', sender: 'Ada', senderId: 'D-ada', at: start,
    text: 'The older decision was to ship Friday.', replyTo: 'near-before',
    quote: { id: 'near-before', sender: 'Alice', text: 'Question near-before' } })
  expect(old?.peerInfo).toEqual({ id: 'D-ada', name: 'Ada', kind: 'group' })
  expect(old?.conversationContext.slice(0, 2).map(message => message.id)).toEqual(['near-before', 'near-after'])
  expect(old?.conversationContext.some(message => message.id === 'recent-30')).toBe(false)
  expect(old?.conversationContext.map(message => message.at)).toEqual(old?.conversationContext.map(message => message.at).sort((a, b) => a - b))
})

it('trusts get-self only for a unique environment-specific corp and staff match', async () => {
  const cli = shMockCli()
  const dws = new Dws(cli.executable, cli.directory, new AbortController().signal)
  const verified = { orgEmployeeModel: { corpId: 'corp', userId: 'me', openDingTalkId: 'D-verified', orgName: 'Verified org', orgUserName: 'Employee' } }
  const query = async (rows: unknown[]) => {
    cli.setJson('self', { result: rows })
    return dws.account()
  }
  const outsiders = [{ orgEmployeeModel: { ...verified.orgEmployeeModel, corpId: 'other' } },
    { orgEmployeeModel: { ...verified.orgEmployeeModel, userId: 'other' } },
    { corpId: 'corp', userId: 'me', openDingTalkId: 'D-incorrect' }]
  await expect(query([...outsiders, verified])).resolves.toMatchObject({ loggedIn: true, account: {
    name: 'Operator', org: 'Verified org', selfOpenDingTalkId: 'D-verified',
  } })
  for (const rows of [outsiders, [verified, verified], [{ orgEmployeeModel: { ...verified.orgEmployeeModel, openDingTalkId: '' } }]]) {
    const result = await query(rows)
    expect(result.loggedIn).toBe(true)
    expect(result.account?.selfOpenDingTalkId).toBeUndefined()
  }
  expect(cli.calls().filter(call => call.args?.includes('get-self')).every(call =>
    JSON.stringify(call.args) === JSON.stringify(['--profile', account.profile, 'contact', 'user', 'get-self', '-f', 'json']))).toBe(true)
})

it('separates exact presentation ownership from business receipt and self-echo protection', async () => {
  const raw = event('self', { own: true })
  const strict = incoming({ ...raw, sender: 'Different display nickname' }, account, 'all-direct')
  expect(strict?.message).toMatchObject({ own: true, senderOpenDingTalkId: account.selfOpenDingTalkId, sender: 'Different display nickname' })
  expect(strict?.outbound).toBe(true)
  const mixed = { ...raw, sender_open_dingtalk_id: dm.peerId, sender: account.name, senderUserId: account.userId }
  expect(incoming(mixed, account, 'all-direct')).toMatchObject({ outbound: true, message: { own: false } })
  expect(incoming({ ...raw, sender_open_dingtalk_id: undefined, senderId: account.selfOpenDingTalkId, isSelf: true }, account, 'all-direct'))
    .toMatchObject({ outbound: true, message: { own: false } })
  expect(incoming({ ...raw, senderOpenDingTalkId: dm.peerId }, account, 'all-direct')).toBeUndefined()
  expect(incoming({ ...raw, senderOpenDingTalkId: account.selfOpenDingTalkId }, account, dm, 'display')?.message.own).toBe(true)
})

it('reclassifies only active profile display rows across identity changes, idempotently', async () => {
  const generate = vi.fn<Generate>()
  const f = await fixture(generate, mock => mock.directory.mockResolvedValue([{ ...dm, updatedAt: Date.now() }]))
  cleanup.push(f.close)
  const business = () => ['dt_message', 'dt_draft', 'dt_job', 'dt_send', 'dt_conversation'].map(table => f.store.db.prepare(`SELECT * FROM ${table}`).all())
  const original = business()
  const checkpoint = historyState(f)
  const write = f.store.db.prepare('INSERT INTO dt_display_message(profile,id,conversation,at,value) VALUES(?,?,?,?,?)')
  const stamp = f.time()
  const rows = [
    { id: 'correct-owned', senderOpenDingTalkId: account.selfOpenDingTalkId, own: false },
    { id: 'same-nickname', senderOpenDingTalkId: dm.peerId, own: true },
    { id: 'legacy-without-provenance', senderId: account.selfOpenDingTalkId, own: true },
  ]
  rows.forEach((row, index) => write.run(account.profile, row.id, dm.id, stamp + index, JSON.stringify({
    ...historical(row.id, stamp + index).message, ...row, sender: 'A nickname',
  })))
  write.run('other:staff', 'correct-owned', dm.id, stamp, JSON.stringify({ own: true }))
  await f.service.checkLogin()
  expect(f.service.messages(dm.id, account.profile).messages.map(({ own, sender }) => [own, sender]))
    .toEqual([[true, account.name], [false, 'A nickname'], [false, 'A nickname']])
  const stored = () => f.store.db.prepare('SELECT * FROM dt_display_message ORDER BY seq').all()
  const once = stored()
  await f.service.checkLogin()
  expect(stored()).toEqual(once)
  f.dws.current = { ...account, selfOpenDingTalkId: undefined }
  await f.service.checkLogin()
  expect(f.service.messages(dm.id, account.profile).messages.every(message => !message.own)).toBe(true)
  expect(stored().at(-1)).toEqual(once.at(-1))
  expect(business()).toEqual(original)
  expect(historyState(f)).toEqual(checkpoint)
  expect(generate).not.toHaveBeenCalled()
  expect(f.dws.send).not.toHaveBeenCalled()
})

it.concurrent.each([
  ['unique', ['D-self', 'D-alice', 'D-alice'], true],
  ['ambiguous', ['D-self', 'D-alice', 'D-third'], false],
  ['missing sender', ['D-alice', ''], false],
  ['self only', ['D-self'], false],
  ['no history', [], false],
  ['foreign row', ['D-alice', 'D-self'], false],
  ['conflicting scope', ['D-alice'], false],
  ['unverified self', ['D-alice'], false],
  ['history error', ['D-alice'], false],
] as const)('requires explicit DM peer evidence for %s history', async (label, senders, accepted) => {
  const cli = shMockCli(false)
  try {
    const signal = new AbortController().signal
    const dws = new Dws(cli.executable, cli.directory, signal)
    const messages = senders.map((senderOpenDingTalkId, index) => ({
      messageId: `fixture-${index}`, openConversationId: index === 1 && label === 'foreign row' ? group.id : dm.id,
      ...(label === 'conflicting scope' ? { conversation_id: group.id } : {}),
      senderOpenDingTalkId, senderId: 'ambiguous-projected-id', createTime: Date.now(), text: 'Mock message',
    }))
    cli.setJson('displayHistory', label === 'history error' ? { ok: false } : { messages, hasMore: false })
    const candidate = vi.fn()
    const result = dws.recentMessages(label === 'unverified self' ? { ...account, selfOpenDingTalkId: undefined } : account,
      { ...dm, peerId: undefined }, signal, { candidate })
    if (label === 'history error') await expect(result).rejects.toThrow('dws read failed')
    else await result
    if (accepted) expect(candidate).toHaveBeenCalledExactlyOnceWith(dm.peerId)
    else expect(candidate).not.toHaveBeenCalled()
  } finally { cli.close() }
})

it.concurrent.each(['external', 'no organization', 'same organization', 'different peer', 'different', 'missing', 'group', 'flat', 'error'] as const)('validates nested conversation info for %s lookup', async label => {
  const cli = shMockCli(false)
  try {
    const signal = new AbortController().signal
    const dws = new Dws(cli.executable, cli.directory, signal)
    const nested = { result: { conversationInfo: {
      singleChat: label !== 'group', openConversationId: label === 'missing' ? undefined : label === 'different' ? group.id : dm.id,
      title: 'Mock peer', peer: { openDingTalkId: label === 'different peer' ? 'other-peer' : dm.peerId,
        corpId: label === 'no organization' ? undefined : label === 'same organization' ? 'corp' : 'outside', userId: 'fixture-staff' },
    } } }
    cli.setJson('conversationInfo', label === 'error' ? { ok: false } : label === 'flat' ? nested.result.conversationInfo : nested)
    const response = dws.describe(account, dm, signal)
    if (label === 'external' || label === 'no organization') await expect(response).resolves.toStrictEqual({ title: 'Mock peer', org: null })
    else if (label === 'same organization') await expect(response).resolves.toStrictEqual({ title: 'Mock peer', org: account.org })
    else await expect(response).rejects.toThrow()
    expect(cli.calls()[0]?.args).toEqual(['--profile', account.profile, 'chat', '+conversation-info', '--open-dingtalk-id', dm.peerId, '-f', 'json'])
  } finally { cli.close() }
})

it.each(['resolved', 'mismatch', 'concurrent update'] as const)('backfills missing peer safely with %s verification', async label => {
  const missingPeer = { ...dm, peerId: undefined }
  const result = Promise.withResolvers<{ title: string }>()
  const describe = vi.fn(() => result.promise)
  const f = await fixture(undefined, mock => {
    mock.directory.mockResolvedValue([{ ...missingPeer, updatedAt: Date.now() }])
    mock.describe = describe
    mock.recentMessages.mockImplementation(async (_account, _target, _signal, options) => {
      options?.candidate?.(dm.peerId)
      return [{ ...historical('fixture-history', Date.now()).message, senderOpenDingTalkId: dm.peerId }]
    })
  })
  cleanup.push(f.close)
  const checkpoint = historyState(f)
  const load = f.service.refreshHistory(dm.id, account.profile, true)
  const second = f.service.refreshHistory(dm.id, account.profile, true)
  await vi.waitFor(() => expect(describe).toHaveBeenCalledOnce())
  if (label === 'concurrent update') f.store.db.prepare('UPDATE dt_conversation SET peerId=? WHERE profile=? AND id=?')
    .run('previously-verified-peer', account.profile, dm.id)
  if (label === 'mismatch') result.reject(new Error('different conversation'))
  else result.resolve({ title: 'Verified fixture' })
  await expect(Promise.all([load, second])).resolves.toEqual([{ count: 1 }, { count: 1 }])
  await expect(f.service.refreshHistory(dm.id, account.profile, true)).resolves.toEqual({ count: 0 })
  expect(f.service.conversations().items[0]?.peerId).toBe(label === 'resolved' ? dm.peerId : label === 'mismatch' ? null : 'previously-verified-peer')
  expect(f.dws.recentMessages).toHaveBeenCalledOnce()
  expect(describe).toHaveBeenCalledOnce()
  expect(f.store.db.prepare('SELECT * FROM dt_message').all()).toEqual([])
  expect(historyState(f)).toEqual(checkpoint)
})

it('retries peer verification from display history after backoff without reloading the remote window', async () => {
  const cli = shMockCli()
  const dws = new Dws(cli.executable, cli.directory, new AbortController().signal)
  const generate = vi.fn<Generate>()
  const at = Date.now() - 1000
  const messages = [account.selfOpenDingTalkId, dm.peerId, dm.peerId].map((senderOpenDingTalkId, index) => ({
    messageId: `cached-${index}`, openConversationId: dm.id, senderOpenDingTalkId,
    senderId: `untrusted-${index}`, createTime: at + index, text: 'Mock cached message',
  }))
  const saveTimeline = (value: { displayHistory?: unknown; conversationInfo?: unknown }) => {
    if (value.displayHistory !== undefined) cli.setJson('displayHistory', value.displayHistory)
    if (value.conversationInfo !== undefined) cli.setJson('conversationInfo', value.conversationInfo)
  }
  saveTimeline({ displayHistory: { messages }, conversationInfo: { ok: false } })
  const f = await fixture(generate, mock => {
    mock.directory.mockResolvedValue([{ ...dm, peerId: undefined, updatedAt: at }])
    mock.recentMessages.mockImplementation(dws.recentMessages.bind(dws))
    mock.describe = dws.describe.bind(dws)
  })
  cleanup.push(f.close)
  const checkpoint = historyState(f)
  const open = () => f.service.refreshHistory(dm.id, account.profile, true)
  const reads = () => cli.calls().filter(call => call.args?.includes('list') && call.args.includes('message'))
  const lookups = () => cli.calls().filter(call => call.args?.includes('+conversation-info'))
  await expect(open()).resolves.toEqual({ count: 3 })
  expect(f.service.conversations().items[0]?.peerId).toBeNull()
  const displayed = f.service.messages(dm.id, account.profile).messages
  expect(displayed.map(({ own, displayOnly }) => [own, displayOnly])).toEqual([[true, true], [false, true], [false, true]])
  await expect(open()).resolves.toEqual({ count: 0 })
  expect(reads()).toHaveLength(1)
  expect(lookups()).toHaveLength(1)

  f.advance(120_000)
  saveTimeline({ displayHistory: { ok: false }, conversationInfo: { result: { conversationInfo: {
    openConversationId: dm.id, singleChat: true, title: 'Verified fixture', peer: { openDingTalkId: dm.peerId },
  } } } })
  await expect(open()).resolves.toEqual({ count: 0 })
  expect(reads()).toHaveLength(1)
  expect(lookups().map(call => call.args)).toEqual(Array(2).fill(
    ['--profile', account.profile, 'chat', '+conversation-info', '--open-dingtalk-id', dm.peerId, '-f', 'json']))
  expect(f.service.messages(dm.id, account.profile).messages).toEqual(displayed)
  expect(f.service.conversations().items[0]).toMatchObject({ peerId: dm.peerId, title: 'Verified fixture', unreadCount: 0, pendingDraftCount: 0 })
  expect(f.store.db.prepare('SELECT readSeq, historyLoaded FROM dt_conversation').get()).toEqual({ readSeq: 0, historyLoaded: 1 })
  for (const table of ['dt_message', 'dt_draft', 'dt_job', 'dt_send']) expect(f.store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
  expect(historyState(f)).toEqual(checkpoint)
  expect(existsSync(f.memory)).toBe(false)
  expect(generate).not.toHaveBeenCalled()
  expect(f.dws.send).not.toHaveBeenCalled()
})

it.each(['unique', 'unknown sender', 'multiple peers', 'previously rejected window'] as const)(
  'checks %s evidence in previously loaded display history without requesting remote history', async evidence => {
    const cli = shMockCli()
    const dws = new Dws(cli.executable, cli.directory, new AbortController().signal)
    const generate = vi.fn<Generate>()
    cli.setJson('displayHistory', { ok: false })
    cli.setJson('conversationInfo', { result: { conversationInfo: { openConversationId: dm.id, singleChat: true, title: 'Verified legacy fixture' } } })
    const f = await fixture(generate, mock => {
      mock.directory.mockResolvedValue([{ ...dm, peerId: undefined, updatedAt: Date.now() }])
      mock.recentMessages.mockImplementation(dws.recentMessages.bind(dws))
      mock.describe = vi.fn(dws.describe.bind(dws))
    })
    cleanup.push(f.close)
    const checkpoint = historyState(f)
    const visuals = evidence === 'previously rejected window' ? '{"historyPeer":null}' : '{}'
    f.store.db.prepare('UPDATE dt_conversation SET historyLoaded=1, visuals=? WHERE profile=? AND id=?').run(visuals, account.profile, dm.id)
    const write = f.store.db.prepare('INSERT INTO dt_display_message(profile,id,conversation,at,value) VALUES(?,?,?,?,?)')
    const store = (profile: string, conversation: string, id: string, senderOpenDingTalkId?: string) => write.run(
      profile, id, conversation, f.time(), JSON.stringify({ ...historical(id, f.time()).message, conversation, senderOpenDingTalkId }))
    store(account.profile, dm.id, 'legacy-self', account.selfOpenDingTalkId)
    store(account.profile, dm.id, 'legacy-peer', dm.peerId)
    store(account.profile, dm.id, 'legacy-duplicate', evidence === 'unknown sender' ? undefined : evidence === 'multiple peers' ? 'D-third' : dm.peerId)
    store('fixture:other', dm.id, 'other-profile', 'D-stranger')
    store(account.profile, group.id, 'other-conversation')

    await expect(f.service.refreshHistory(dm.id, account.profile, true)).resolves.toEqual({ count: 0 })
    await expect(f.service.refreshHistory(dm.id, account.profile, true)).resolves.toEqual({ count: 0 })
    expect(f.dws.recentMessages).not.toHaveBeenCalled()
    if (evidence === 'unique') {
      expect(cli.calls()).toEqual([{ args: ['--profile', account.profile, 'chat', '+conversation-info', '--open-dingtalk-id', dm.peerId, '-f', 'json'] }])
      expect(f.service.conversations().items[0]).toMatchObject({ peerId: dm.peerId, title: 'Verified legacy fixture' })
    } else {
      expect(f.dws.describe).not.toHaveBeenCalled()
      expect(f.service.conversations().items[0]?.peerId).toBeNull()
    }
    expect(f.store.db.prepare('SELECT readSeq FROM dt_conversation').get()).toEqual({ readSeq: 0 })
    expect(f.store.db.prepare('SELECT COUNT(*) AS count FROM dt_display_message').get()).toEqual({ count: 5 })
    for (const table of ['dt_message', 'dt_draft', 'dt_job', 'dt_send']) expect(f.store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
    expect(historyState(f)).toEqual(checkpoint)
    expect(existsSync(f.memory)).toBe(false)
    expect(generate).not.toHaveBeenCalled()
  })

it('uses one chronological preview across three sources with deterministic ties, no duplicate, and no blank override', async () => {
  const f = await open()
  f.ingest('first', { text: 'Archived text' })
  await f.service.idle()
  const draft = f.draft()
  expect(f.service.conversations().items[0]).toMatchObject({ preview: 'Archived text', previewAt: f.time() })
  const display = (...messages: { id: string; at: number; text: string }[]) => {
    f.dws.recentMessages.mockResolvedValue(messages.map(row => ({ ...historical(row.id, row.at).message, ...row })))
    return f.service.refreshHistory(dm.id, account.profile)
  }
  await display({ id: 'first', at: f.time() + 200, text: 'Shadow history' }, { id: 'blank', at: f.time() + 300, text: ' \t\n ' })
  expect(f.service.conversations().items[0]).toMatchObject({ preview: 'Archived text', previewAt: f.time(), unreadCount: 1 })
  await display({ id: 'new', at: f.time() + 50, text: 'New visible text' })
  expect(f.service.conversations().items[0]).toMatchObject({ preview: 'New visible text', previewAt: f.time() + 50 })
  const changeDraft = f.store.db.prepare('UPDATE dt_draft SET state=?, at=?, value=? WHERE id=?')
  changeDraft.run('pending_review', f.time() + 50, JSON.stringify({ ...draft, text: 'Latest pending draft' }), draft.id)
  expect(f.service.conversations().items[0]).toMatchObject({ preview: 'Latest pending draft', previewAt: f.time() + 50 })
  changeDraft.run('dismissed', f.time() + 500, JSON.stringify({ ...draft, text: 'Dismissed text' }), draft.id)
  expect(f.service.conversations('New visible').items[0]).toMatchObject({ preview: 'New visible text', previewAt: f.time() + 50, unreadCount: 1 })
  expect(f.service.messages(dm.id, account.profile).messages.filter(row => row.id === 'first')).toHaveLength(1)
})

it('fills missing directory previews asynchronously, limits reads and concurrency, and keeps all business tables untouched', async () => {
  const release = Promise.withResolvers<void>()
  const generate = vi.fn<Generate>()
  const directory = (at: number) => Array.from({ length: 19 }, (_, index) => ({ ...group, id: `fixture-preview-${index}`, updatedAt: at }))
  let running = 0, peak = 0
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>(async (_account, target) => {
    peak = Math.max(peak, ++running)
    await release.promise
    --running
    if (target.id === 'fixture-preview-1') throw new Error('fixture unavailable')
    return [{ ...historical(`message-${target.id}`, Date.now()).message, conversation: target.id, text: 'Fixture preview' }]
  })
  const f = await fixture(generate, mock => { mock.preview = preview; mock.directory.mockResolvedValue(directory(Date.now())) })
  cleanup.push(f.close)
  const checkpoint = historyState(f)
  try {
    expect(preview).toHaveBeenCalledTimes(3)
    expect(f.service.conversations().items.filter(item => item.preview)).toHaveLength(0)
    release.resolve()
    await vi.waitFor(() => expect(f.service.conversations().items.filter(item => item.preview)).toHaveLength(11))
    expect(preview).toHaveBeenCalledTimes(12)
    await f.service.refreshDirectory(account.profile)
    await vi.waitFor(() => expect(f.service.conversations().items.filter(item => item.preview)).toHaveLength(18))
    await f.service.refreshDirectory(account.profile)
    expect(preview).toHaveBeenCalledTimes(19)
    expect(peak).toBe(3)
    expect(f.service.conversations().items.every(item => item.unreadCount === 0 && !item.hasMentionMe)).toBe(true)
    expect(historyState(f)).toEqual(checkpoint)
    for (const table of ['dt_message', 'dt_draft', 'dt_job', 'dt_send']) expect(f.store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
    expect(generate).not.toHaveBeenCalled()
  } finally { release.resolve() }
})

it('rotates directory previews past twelve persistently empty or failed groups', async () => {
  const start = Date.now() - 1000
  const groups = Array.from({ length: 13 }, (_, index) => ({ ...group, id: `rotation-${index}`, updatedAt: start }))
  const healthy = groups[12]!
  let version = start
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>(async (_account, target) => {
    if (target.id === healthy.id) return [{ ...historical(`healthy-${version}`, version).message, conversation: target.id }]
    if (target.id === groups[0]!.id) throw new Error('Fixture preview unavailable')
    return []
  })
  const f = await fixture(undefined, mock => { mock.preview = preview; mock.directory.mockResolvedValue([healthy]) })
  cleanup.push(f.close)
  const summary = () => f.service.conversations().items.find(item => item.id === healthy.id)
  expect(summary()).toMatchObject({ preview: `Question healthy-${start}`, previewAt: start })

  version += 100
  f.dws.directory.mockResolvedValue(groups.map(entry => ({ ...entry, updatedAt: version })))
  for (const total of [13, 25, 37]) {
    f.advance(60_000)
    await f.service.refreshDirectory(account.profile)
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(total))
  }
  const ids = preview.mock.calls.map(([, target]) => target.id)
  expect(ids.slice(1, 13)).toEqual(groups.slice(0, 12).map(entry => entry.id))
  expect(ids[13]).toBe(healthy.id)
  expect(ids.slice(25).sort()).toEqual(groups.slice(0, 12).map(entry => entry.id).sort())
  expect(summary()).toMatchObject({ preview: `Question healthy-${version}`, previewAt: version })
})

it('runs a queued directory refresh after an in-flight preview without another directory request', async () => {
  const at = Date.now() - 1000
  const a = { ...group, id: 'queued-a', updatedAt: at }
  const b = { ...group, id: 'queued-b', updatedAt: at }
  const previewMessage = (id: string, version: number) => ({ ...historical(`${id}-${version}`, version).message, conversation: id })
  const release = Promise.withResolvers<ReturnType<typeof previewMessage>[]>()
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>()
    .mockReturnValueOnce(release.promise).mockImplementation(async (_account, target) => [previewMessage(target.id, at + 1)])
  const f = await fixture(undefined, mock => { mock.preview = preview; mock.directory.mockResolvedValue([a]) })
  cleanup.push(f.close, () => release.resolve([]))

  expect(preview).toHaveBeenCalledOnce()
  f.advance(60_000)
  f.dws.directory.mockResolvedValue([{ ...a, updatedAt: at + 1 }, { ...b, updatedAt: at + 1 }])
  await expect(f.service.refreshDirectory(account.profile)).resolves.toEqual({ count: 2 })
  expect(preview).toHaveBeenCalledOnce()
  release.resolve([previewMessage(a.id, at)])
  await vi.waitFor(() => expect(f.service.conversations().items).toMatchObject([
    { id: a.id, preview: `Question ${a.id}-${at + 1}` }, { id: b.id, preview: `Question ${b.id}-${at + 1}` },
  ]))
  expect(f.dws.directory).toHaveBeenCalledTimes(2)
  expect(preview.mock.calls.map(([, target]) => target.id)).toEqual([a.id, b.id, a.id])
})

it('merges overlapping directory refreshes, preserving omitted groups and updating repeated entries', async () => {
  const at = Date.now() - 1000
  const a = { ...group, id: 'merged-a', updatedAt: at }
  const b = { ...group, id: 'merged-b', updatedAt: at }
  const c = { ...group, id: 'merged-c', updatedAt: at }
  const latestC = { ...c, title: 'Latest fixture title', updatedAt: at + 1 }
  const extra = Array.from({ length: 11 }, (_, index) => ({ ...group, id: `merged-extra-${index}`, updatedAt: at }))
  const message = (id: string) => ({ ...historical(id, at + 1).message, conversation: id })
  const release = Promise.withResolvers<ReturnType<typeof message>[]>()
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>()
    .mockReturnValueOnce(release.promise).mockImplementation(async (_account, target) => [message(target.id)])
  const f = await fixture(undefined, mock => { mock.preview = preview; mock.directory.mockResolvedValue([a]) })
  cleanup.push(f.close, () => release.resolve([]))

  f.dws.directory.mockResolvedValue([b, c, ...extra])
  await expect(f.service.refreshDirectory(account.profile)).resolves.toEqual({ count: 13 })
  f.dws.directory.mockResolvedValue([latestC])
  await expect(f.service.refreshDirectory(account.profile)).resolves.toEqual({ count: 1 })
  expect(preview.mock.calls.map(([, target]) => target.id)).toEqual([a.id])
  release.resolve([message(a.id)])
  await vi.waitFor(() => expect(f.service.conversations().items.filter(item => item.preview)).toHaveLength(13))
  expect(f.dws.directory).toHaveBeenCalledTimes(3)
  expect(preview).toHaveBeenCalledTimes(13)
  expect(preview.mock.calls[2]?.[1]).toEqual(latestC)
  expect(f.service.conversations().items.find(item => item.id === b.id)?.preview).toBe('Question merged-b')
  expect(f.service.conversations().items.find(item => item.id === c.id)?.preview).toBe('Question merged-c')

  await f.service.refreshDirectory(account.profile)
  await vi.waitFor(() => expect(f.service.conversations().items.filter(item => item.preview)).toHaveLength(14))
  expect(preview).toHaveBeenCalledTimes(14)
  expect(preview.mock.lastCall?.[1]).toEqual(extra.at(-1))
})

async function stagePreviewUpdate() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  cleanup.push(() => { vi.useRealTimers() })
  const at = Date.now() - 2000
  const b = { ...group, id: 'deferred-b', updatedAt: at }
  const c = { ...group, id: 'deferred-c', updatedAt: at + 1000 }
  const message = (id: string, version: number) => ({ ...historical(id + '-' + version, version).message, conversation: id })
  const release = Promise.withResolvers<ReturnType<typeof message>[]>()
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>()
    .mockReturnValueOnce(release.promise).mockImplementation(async (_account, target) => [message(target.id, c.updatedAt)])
  const f = await fixture(undefined, mock => { mock.preview = preview; mock.directory.mockResolvedValue([b]) })
  cleanup.push(f.close, () => release.resolve([]))
  const advance = (ms: number) => {
    f.advance(ms)
    return vi.advanceTimersByTimeAsync(ms)
  }
  const summary = (id: string) => f.service.conversations().items.find(item => item.id === id)

  expect(preview).toHaveBeenCalledOnce()
  await advance(1000)
  f.dws.directory.mockResolvedValue([c, { ...b, updatedAt: c.updatedAt }])
  await f.service.refreshDirectory(account.profile)
  expect(preview).toHaveBeenCalledOnce()
  release.resolve([message(b.id, b.updatedAt)])
  await vi.advanceTimersByTimeAsync(0)
  expect(preview.mock.calls.map(([, target]) => target.id)).toEqual([b.id, c.id])
  expect(summary(b.id)?.previewAt).toBe(b.updatedAt)
  expect(summary(c.id)?.previewAt).toBe(c.updatedAt)
  expect(vi.getTimerCount()).toBe(1)
  return { ...f, b, c, preview, message, advance, summary }
}

it('preserves an advanced in-flight preview through cooldown and an omitting refresh, then resumes automatically', async () => {
  const f = await stagePreviewUpdate()
  const checkpoint = f.store.db.prepare('SELECT checkpoint FROM dt_profile').all()
  f.dws.directory.mockResolvedValue([f.c])
  await f.service.refreshDirectory(account.profile)
  await f.advance(58_999)
  expect(f.preview).toHaveBeenCalledTimes(2)
  expect(f.summary(f.b.id)?.previewAt).toBe(f.b.updatedAt)
  expect(vi.getTimerCount()).toBe(1)

  await f.advance(1)
  expect(f.preview.mock.calls.map(([, target]) => target.id)).toEqual([f.b.id, f.c.id, f.b.id])
  expect(f.preview.mock.lastCall?.[1]).toMatchObject({ updatedAt: f.c.updatedAt })
  expect(f.dws.directory).toHaveBeenCalledTimes(3)
  expect(f.summary(f.b.id)?.previewAt).toBe(f.c.updatedAt)
  expect(vi.getTimerCount()).toBe(0)
  for (const table of ['dt_message', 'dt_draft', 'dt_job', 'dt_send']) {
    expect(f.store.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
  }
  expect(f.store.db.prepare('SELECT checkpoint FROM dt_profile').all()).toEqual(checkpoint)
  expect(f.store.db.prepare('SELECT DISTINCT readSeq FROM dt_conversation').all()).toEqual([{ readSeq: 0 }])
  expect(f.service.conversations().items.map(item => item.unreadCount)).toEqual([0, 0])
  expect(f.dws.send).not.toHaveBeenCalled()
})

it.each(['empty', 'failed'])('does not automatically retry an unchanged %s preview', async result => {
  const at = Date.now() - 1000
  const release = Promise.withResolvers<ReturnType<typeof historical>['message'][]>()
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>().mockReturnValueOnce(release.promise)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  cleanup.push(() => { vi.useRealTimers() })
  const f = await fixture(undefined, mock => { mock.preview = preview; mock.directory.mockResolvedValue([{ ...group, updatedAt: at }]) })
  cleanup.push(f.close, () => release.resolve([]))
  await f.service.refreshDirectory(account.profile)
  if (result === 'empty') release.resolve([])
  else release.reject(new Error('Fixture preview unavailable'))
  await vi.advanceTimersByTimeAsync(0)
  expect(vi.getTimerCount()).toBe(0)
  f.advance(120_000)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(preview).toHaveBeenCalledOnce()
})

it('consumes an advanced version once even when its automatic preview returns empty', async () => {
  const f = await stagePreviewUpdate()
  f.preview.mockResolvedValueOnce([])
  await f.advance(59_000)
  expect(f.preview).toHaveBeenCalledTimes(3)
  expect(f.summary(f.b.id)?.previewAt).toBe(f.b.updatedAt)
  expect(vi.getTimerCount()).toBe(0)
  await f.advance(60_000)
  expect(f.preview).toHaveBeenCalledTimes(3)
})

it.each(['disconnect', 'stop', 'switch account', 'manual history'])('does not reissue an expired preview after %s', async action => {
  const f = await stagePreviewUpdate()
  if (action === 'disconnect') {
    f.dws.listeners.get('at-me')!.end()
  } else if (action === 'stop') {
    await f.service.stop()
  } else if (action === 'switch account') {
    f.dws.current = { ...account, profile: 'corp:other', userId: 'other' }
    f.dws.directory.mockResolvedValue([])
    f.service.refresh()
    await vi.waitFor(() => expect(f.service.status()).toMatchObject({
      account: { profile: 'corp:other' }, connectionState: 'connected',
    }))
  } else {
    f.dws.recentMessages.mockResolvedValue([{ ...f.message(f.b.id, f.c.updatedAt), id: 'manual-latest' }])
    await f.service.refreshHistory(f.b.id, account.profile)
    expect(f.summary(f.b.id)?.previewAt).toBe(f.c.updatedAt)
  }
  expect(vi.getTimerCount()).toBe(0)
  await f.advance(60_000)
  expect(f.preview).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('clears the preview batch at its deadline and discards a late executor result', async () => {
  const at = Date.now() - 1000
  const a = { ...group, id: 'timeout-a', updatedAt: at }
  const b = { ...group, id: 'timeout-b', updatedAt: at }
  const late = Promise.withResolvers<ReturnType<typeof historical>['message'][]>()
  const deadline = new AbortController()
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce([{ ...historical('on time', at).message, conversation: b.id }])
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  try {
    const f = await fixture(undefined, mock => { mock.preview = preview; mock.directory.mockResolvedValue([a]) })
    cleanup.push(f.close, () => late.resolve([]))
    expect(timeout).toHaveBeenCalledWith(30_000)
    f.dws.directory.mockResolvedValue([a, b])
    await f.service.refreshDirectory(account.profile)
    deadline.abort()
    await vi.waitFor(() => expect(f.service.conversations().items.find(item => item.id === b.id)?.preview).toBe('Question on time'))
    late.resolve([{ ...historical('too late', at).message, conversation: a.id }])
    await late.promise
    expect(f.service.conversations().items.find(item => item.id === a.id)?.preview).toBe('')
    expect(preview).toHaveBeenCalledTimes(2)
  } finally { timeout.mockRestore() }
})

it('discards old profile preview and peer lookup responses while the new profile can refresh', async () => {
  const at = Date.now() - 1000
  const other = { ...account, profile: 'corp:other', userId: 'other', selfOpenDingTalkId: 'D-other' }
  const entries = [{ ...group, updatedAt: at }, { ...dm, peerId: undefined, updatedAt: at }]
  const message = (id: string) => ({ ...historical(id, at).message, conversation: group.id })
  const previewResult = Promise.withResolvers<ReturnType<typeof message>[]>()
  const peerResult = Promise.withResolvers<{ title: string }>()
  const describe = vi.fn(() => peerResult.promise)
  const f = await fixture(undefined, mock => {
    mock.directory.mockResolvedValue(entries)
    mock.preview = async (selected, target) => target.kind === 'dm' ? []
      : selected.profile === account.profile ? previewResult.promise : [message('new profile')]
    mock.describe = describe
    mock.recentMessages.mockImplementation(async (_account, _target, _signal, options) => {
      options?.candidate?.(dm.peerId)
      return [{ ...historical('old cached history', at).message, senderOpenDingTalkId: dm.peerId }]
    })
  })
  cleanup.push(f.close, () => { previewResult.resolve([]); peerResult.resolve({ title: 'Fixture peer' }) })
  const oldHistory = f.service.refreshHistory(dm.id, account.profile, true)
  await vi.waitFor(() => expect(describe).toHaveBeenCalledOnce())
  f.dws.current = other
  f.service.refresh()
  await vi.waitFor(() => expect(f.service.conversations().items.find(item => item.id === group.id)?.preview).toBe('Question new profile'))
  previewResult.resolve([message('old profile')])
  peerResult.resolve({ title: 'Stale peer' })
  await expect(oldHistory).resolves.toEqual({ count: 1 })
  expect(f.store.db.prepare('SELECT profile, id FROM dt_display_message ORDER BY seq').all()).toEqual([
    { profile: account.profile, id: 'old cached history' }, { profile: other.profile, id: 'new profile' },
  ])
  expect(f.store.db.prepare("SELECT peerId FROM dt_conversation WHERE kind='dm'").all()).toEqual([{ peerId: null }, { peerId: null }])
})

it('releases the directory loading state and accepts a new refresh after a same-profile disconnect', async () => {
  const entry = { ...group, updatedAt: Date.now() }
  const f = await fixture(undefined, mock => mock.directory.mockResolvedValue([entry]))
  cleanup.push(f.close)
  const late = Promise.withResolvers<Awaited<ReturnType<typeof f.dws.directory>>>()
  cleanup.push(() => late.resolve([]))
  f.dws.directory.mockReturnValueOnce(late.promise)
  const stale = expect(f.service.refreshDirectory(account.profile)).rejects.toThrow('offline')
  expect(f.service.status().directoryState).toBe('loading')
  f.dws.listeners.get('at-me')!.end()
  await vi.waitFor(() => expect(f.service.status()).toMatchObject({ connectionState: 'connected', directoryState: 'failed' }))
  await expect(f.service.refreshDirectory(account.profile)).resolves.toEqual({ count: 1 })
  late.resolve([{ ...entry, id: 'stale-directory-entry' }])
  await stale
  expect(f.service.status().directoryState).toBe('ready')
  expect(f.service.conversations().items.map(item => item.id)).toEqual([entry.id])
})

it('updates an old group preview on directory advance without using a draft timestamp or admitting unmentioned messages', async () => {
  const start = Date.now() - 1000
  const previewMessage = (id: string, at: number) => ({ ...historical(id, at).message, conversation: group.id })
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>()
    .mockResolvedValueOnce([previewMessage('old summary', start)])
    .mockResolvedValueOnce([previewMessage('new summary', start + 400), previewMessage('over limit', start + 500)])
  const generate = vi.fn<Generate>()
  const f = await fixture(generate, dws => {
    dws.preview = preview
    dws.directory.mockResolvedValue([{ ...group, updatedAt: start }])
  })
  cleanup.push(f.close)
  expect(f.service.conversations().items[0]).toMatchObject({ preview: 'Question old summary', previewAt: start })
  const draft = JSON.stringify({ id: 'local-draft', text: 'Pending draft from later than the directory' })
  f.store.db.prepare(`INSERT INTO dt_draft(id,profile,conversation,state,at,cutoff,value) VALUES(?,?,?,'pending_review',?,0,?)`)
    .run('local-draft', account.profile, group.id, start + 300, draft)
  const before = historyState(f)
  f.ingest('new summary', { target: group, mention: false })
  f.dws.directory.mockResolvedValue([{ ...group, updatedAt: start + 200 }])
  await f.service.refreshDirectory(account.profile)
  expect(preview).toHaveBeenCalledOnce()
  f.advance(60_000)
  await f.service.refreshDirectory(account.profile)
  await vi.waitFor(() => expect(f.service.conversations().items[0]).toMatchObject({
    preview: 'Question new summary', previewAt: start + 400, unreadCount: 0, hasMentionMe: false, pendingDraftCount: 1,
  }))
  await f.service.refreshDirectory(account.profile)
  expect(preview).toHaveBeenCalledTimes(2)
  expect(f.store.db.prepare('SELECT count(*) AS count FROM dt_display_message').get()).toEqual({ count: 2 })
  for (const table of ['dt_message', 'dt_job', 'dt_send']) expect(f.store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
  expect(f.store.db.prepare('SELECT readSeq FROM dt_conversation').get()).toEqual({ readSeq: 0 })
  expect(f.store.db.prepare('SELECT value FROM dt_draft').get()).toEqual({ value: draft })
  expect(historyState(f)).toEqual(before)
  expect(generate).not.toHaveBeenCalled()
})

it('keeps an existing preview after empty, failed and late older reads and recognizes confirmed history across restart', async () => {
  const start = Date.now() - 1000
  const late = Promise.withResolvers<ReturnType<typeof historical>['message'][]>()
  const preview = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['preview']>>()
    .mockResolvedValueOnce([historical('initial', start).message])
    .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce([]).mockReturnValueOnce(late.promise)
  const f = await fixture(undefined, dws => {
    dws.preview = preview
    dws.directory.mockResolvedValue([{ ...dm, updatedAt: start }])
  })
  cleanup.push(f.close)
  f.dws.directory.mockResolvedValue([{ ...dm, updatedAt: start + 100 }])
  for (const attempts of [2, 3, 4]) {
    f.advance(60_000)
    await f.service.refreshDirectory(account.profile)
    expect(preview).toHaveBeenCalledTimes(attempts)
    expect(f.service.conversations().items[0]?.preview).toBe('Question initial')
  }
  f.dws.recentMessages.mockResolvedValue([historical('confirmed', start + 150).message])
  await f.service.refreshHistory(dm.id, account.profile, true)
  late.resolve([{ ...historical('initial', start).message, text: 'Late old preview' }])
  await late.promise
  expect(f.service.messages(dm.id, account.profile).messages.map(message => message.text)).toEqual(['Question initial', 'Question confirmed'])
  await f.service.stop()
  const restarted = new DingTalk(f.store.db, work => f.store.atomic(work), f.dws, async () => ({}), f.memory, f.time)
  cleanup.push(() => restarted.stop())
  restarted.start()
  await vi.waitFor(() => expect(restarted.status().directoryState).toBe('ready'))
  expect(restarted.conversations().items[0]?.preview).toBe('Question confirmed')
  expect(restarted.messages(dm.id, account.profile).messages.map(message => message.text)).toEqual(['Question initial', 'Question confirmed'])
  expect(preview).toHaveBeenCalledTimes(4)
  await expect(restarted.refreshHistory(dm.id, account.profile, true)).resolves.toEqual({ count: 0 })
  expect(f.dws.recentMessages).toHaveBeenCalledOnce()
})

it.each([dm, group])('loads a complete recent window after one directory preview for $kind', async target => {
  const display = { ...historical('preview', Date.now()).message, conversation: target.id, senderOpenDingTalkId: dm.peerId }
  const generate = vi.fn<Generate>()
  const f = await fixture(generate, dws => {
    dws.preview = async () => [display]
    dws.directory.mockResolvedValue([{ ...target, updatedAt: display.at }])
    dws.recentMessages.mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...display, id: 'manual-refresh', at: display.at + 1 }])
  })
  cleanup.push(f.close)
  expect(f.service.messages(target.id, account.profile).messages).toHaveLength(1)
  const checkpoint = historyState(f)
  await expect(f.service.refreshHistory(target.id, account.profile, true)).rejects.toThrow('offline')
  expect(f.store.db.prepare('SELECT historyLoaded FROM dt_conversation').get()).toEqual({ historyLoaded: 0 })
  await expect(f.service.refreshHistory(target.id, account.profile, true)).resolves.toEqual({ count: 0 })
  expect(f.store.db.prepare('SELECT historyLoaded FROM dt_conversation').get()).toEqual({ historyLoaded: 1 })
  await expect(f.service.refreshHistory(target.id, account.profile, true)).resolves.toEqual({ count: 0 })
  expect(f.dws.recentMessages).toHaveBeenCalledTimes(2)
  await expect(f.service.refreshHistory(target.id, account.profile)).resolves.toEqual({ count: 1 })
  expect(f.service.messages(target.id, account.profile).messages.map(message => message.id)).toEqual(['preview', 'manual-refresh'])
  expect(f.service.conversations().items[0]?.unreadCount).toBe(0)
  expect(historyState(f)).toEqual(checkpoint)
  expect(generate).not.toHaveBeenCalled()
})

it('removes a confirmed stale organization while preserving profile scope and failed or superseded results', async () => {
  const superseded = Promise.withResolvers<{ title: string; org: string }>()
  const describe = vi.fn<NonNullable<import('../src/dingtalk/dws.ts').Connection['describe']>>()
    .mockRejectedValueOnce(new Error('temporary failure')).mockReturnValueOnce(superseded.promise)
    .mockResolvedValueOnce({ title: dm.title, org: null })
  const f = await fixture(undefined, dws => {
    dws.directory.mockResolvedValue([{ ...dm, updatedAt: Date.now(), org: 'Cached org', groupTag: 'Other visual' }])
    dws.describe = describe
  })
  cleanup.push(f.close)
  f.store.db.prepare(`INSERT INTO dt_conversation(profile,id,kind,title,visuals)
    SELECT 'different:account',id,kind,title,visuals FROM dt_conversation WHERE profile=?`).run(account.profile)
  const update = () => f.service.refreshHistory(dm.id, account.profile)
  await update()
  expect(f.service.conversations().items[0]?.org).toBe('Cached org')
  f.advance(600_000)
  await update()
  f.advance(600_000)
  await update()
  await vi.waitFor(() => expect(f.service.conversations().items[0]?.org).toBeUndefined())
  superseded.resolve({ title: dm.title, org: 'Old response' })
  await superseded.promise
  expect(f.service.conversations().items[0]).toMatchObject({ org: undefined, groupTag: 'Other visual' })
  expect(f.store.db.prepare(`SELECT json_type(visuals,'$.org') AS org FROM dt_conversation WHERE profile=?`).get(account.profile)).toEqual({ org: null })
  expect(f.store.db.prepare(`SELECT json_extract(visuals,'$.org') AS org FROM dt_conversation WHERE profile='different:account'`).get())
    .toEqual({ org: 'Cached org' })
})
