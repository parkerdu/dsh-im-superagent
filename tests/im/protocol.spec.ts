import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, expect, it, vi } from 'vitest'
import { Dws } from '../../src/channels/dingtalk/dws.ts'
import { account, dm, fixture, group } from '../fixtures/dingtalk.ts'

it('exempts only permanent direct history refusals and keeps authentication, group and network failures incomplete', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-protocol-'))
  const cli = join(root, 'cli')
  const lifetime = new AbortController()
  const mode = (code: string) => writeFileSync(join(root, 'mode'), code)
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const print = obj => console.log(JSON.stringify(obj))
if (args.includes('list-mentions')) print({conversationMessagesList: []})
else if (args.includes('+recent-conversations')) print({conversations: [{conversationId:'svc',type:'direct',senderType:'system',corpId:''}]})
else if (args.includes('+chat-messages')) {
  const code = fs.readFileSync('mode','utf8')
  console.error(JSON.stringify({error:{code,retryable:code==='ETIMEDOUT'}}))
  process.exitCode = 1
} else if (args.includes('+messages-send')) {
  fs.writeFileSync('sent', JSON.stringify({args, body: fs.readFileSync(0,'utf8')}))
  print({deliveryStatus:'delivered',openMessageId:'received'})
} else process.exitCode = 2
`, { mode: 0o700 })
  mode('CrossOrgPermissionDenied')
  const client = new Dws(cli, root, lifetime.signal)
  const f = await fixture(undefined, mock => {
    mock.catchUp.mockImplementation(client.catchUp.bind(client))
    Object.assign(mock, { historySkipped: client.historySkipped })
  }, false)
  try {
    await vi.waitFor(() => expect(f.service.status()).toMatchObject({ historyIncomplete: false,
      historySkipped: [{ conversation: 'svc', reason: 'CrossOrgPermissionDenied' }] }), { timeout: 5000 })
    const catchUp = () => client.catchUp(account, [{ ...group, threads: [] }], 1, Date.now(), lifetime.signal, () => {})
    await expect(catchUp()).rejects.toThrow('catch-up incomplete')
    await expect(client.catchUp(account, [{ ...dm, threads: [] }], 1, Date.now(), lifetime.signal, () => {}))
      .rejects.toThrow('catch-up incomplete')
    mode('Unauthenticated')
    await expect(catchUp()).rejects.toThrow('catch-up incomplete')
    mode('ETIMEDOUT')
    f.service.refresh()
    await vi.waitFor(() => expect(f.service.status()).toMatchObject({ historyIncomplete: true, reason: 'catchup_failed' }), { timeout: 5000 })
    const body = '[guide](https://docs.example.test/guide)'
    expect(await client.send(account, dm, body, 'dedup')).toEqual({ state: 'delivered', id: 'received' })
    expect(JSON.parse(readFileSync(join(root, 'sent'), 'utf8'))).toMatchObject({
      args: expect.arrayContaining(['--markdown','--body-stdin','--idempotency-key','dedup']), body,
    })
  } finally { lifetime.abort(); await f.close(); rmSync(root, { recursive: true, force: true }) }
})

const denied = { server_error_code: 'CrossOrgPermissionDenied', retryable: false }
const systemDenial = { ...denied, message: '接口暂不支持读取无组织归属的系统账号单聊' }
const cliDenial = { code: 1, server_error_code: 'CrossOrgPermissionDenied', category: 'permission',
  message: '接口暂不支持读取无组织归属的系统账号单聊', operation: 'chat.messages' }
const direct = { conversationId: dm.id, type: 'direct' }
const service = { ...direct, peerType: 'service' }
let historyCli: string
beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'im-history-cli-'))
  historyCli = join(root, 'cli')
  writeFileSync(historyCli, `#!/bin/sh
case "$4" in
  message) test "$5" = list-mentions || exit 2; echo '{"conversationMessagesList":[]}' ;;
  +recent-conversations) IFS= read -r rows < conversations; printf '%s\\n' "$rows" ;;
  +chat-messages) IFS= read -r error < stderr; printf '%s\\n' "$error" >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
  return () => rmSync(root, { recursive: true, force: true })
})

it.concurrent.each([
  { name: 'DWS numeric wrapper without retryable', target: dm, rows: [direct], stderr: { error: cliDenial }, skip: true },
  { name: 'numeric wrapper with false', target: dm, rows: [direct], stderr: { error: { ...cliDenial, retryable: false } }, skip: true },
  { name: 'server message without retryable', target: dm, rows: [], stderr: { error: {
    server_error_code: cliDenial.server_error_code, message: cliDenial.message } }, skip: true },
  ...[true, 'false', null].map(retryable => ({ name: 'invalid retryable ' + retryable, target: dm, rows: [direct],
    stderr: { error: { ...cliDenial, retryable } }, skip: false })),
  { name: 'nested retry conflict', target: dm, rows: [direct], stderr: { error: { ...cliDenial, details: { retryable: true } } }, skip: false },
  ...['Unauthenticated', '1', 2].map(code => ({ name: 'conflicting CLI code ' + code, target: dm, rows: [direct],
    stderr: { error: { ...cliDenial, code } }, skip: false })),
  { name: 'numeric wrapper cannot use nested server code', target: dm, rows: [service],
    stderr: { error: { code: 1, message: cliDenial.message, details: denied } }, skip: false },
  { name: 'no message or retry flag', target: dm, rows: [service],
    stderr: { error: { code: 1, server_error_code: cliDenial.server_error_code } }, skip: false },
  { name: 'missing retry flag cannot borrow nested message', target: dm, rows: [service],
    stderr: { error: { server_error_code: cliDenial.server_error_code, details: { message: cliDenial.message } } }, skip: false },
  { name: 'missing retry flag cannot use code alone', target: dm, rows: [direct],
    stderr: { error: { code: cliDenial.server_error_code, message: cliDenial.message } }, skip: false },
  { name: 'CLI directory conflict', target: dm, rows: [{ ...direct, corpId: 'corp' }], stderr: { error: cliDenial }, skip: false },
  { name: 'CLI group', target: group, rows: [], stderr: { error: cliDenial }, skip: false },
  { name: 'unflagged direct', target: dm, rows: [direct], stderr: { error: systemDenial }, skip: true },
  { name: 'missing optional corpId', target: dm, rows: [direct], stderr: { error: denied }, skip: false },
  { name: 'directory service marker', target: dm, rows: [service], stderr: denied, skip: true },
  { name: 'string tool wrapper', target: dm, rows: [], stderr: { error: { ...systemDenial, code: 'MCP_TOOL_ERROR' } }, skip: false },
  { name: 'message evidence alone', target: dm, rows: [], stderr: { error: systemDenial }, skip: true },
  { name: 'unknown affiliation', target: dm, rows: [], stderr: { error: denied }, skip: false },
  { name: 'organization member', target: dm, rows: [{ ...direct, corpId: 'corp' }], stderr: { error: denied }, skip: false },
  { name: 'directory org overrides message', target: dm, rows: [{ ...direct, corpId: 'corp' }], stderr: { error: systemDenial }, skip: false },
  { name: 'duplicate directory conflict', target: dm, rows: [{ ...direct, orgId: 'corp' }, service], stderr: { error: systemDenial }, skip: false },
  { name: 'error org overrides message', target: dm, rows: [service], stderr: { error: { ...systemDenial, corpId: 'corp' } }, skip: false },
  { name: 'nested org conflict', target: dm, rows: [service], stderr: { error: { ...systemDenial, details: { orgId: 'corp' } } }, skip: false },
  { name: 'auth overrides nested code', target: dm, rows: [direct],
    stderr: { error: { code: 'Unauthenticated', retryable: false, details: { server_error_code: denied.server_error_code, message: '无组织归属' } } }, skip: false },
  { name: 'unknown wrapper', target: dm, rows: [service], stderr: { error: { ...systemDenial, code: 'Unknown' } }, skip: false },
  ...[401, 408, 429, 503].map(status_code => ({ name: 'status_code ' + status_code, target: dm, rows: [service],
    stderr: { error: { ...cliDenial, status_code } }, skip: false })),
  { name: 'nested HTTP status', target: dm, rows: [service], stderr: { error: { ...systemDenial, details: { http_status: '429' } } }, skip: false },
  { name: 'plain text', target: dm, rows: [service], stderr: 'CrossOrgPermissionDenied 无组织归属的系统账号单聊 retryable=false', skip: false },
  { name: 'group', target: group, rows: [], stderr: { error: systemDenial }, skip: false },
  { name: 'timeout', target: dm, rows: [direct], stderr: { error: { code: 'ETIMEDOUT', retryable: true } }, skip: false },
  { name: 'authentication', target: dm, rows: [direct], stderr: { error: { code: 'Unauthenticated', retryable: false } }, skip: false },
  { name: 'rate limit', target: dm, rows: [direct], stderr: { error: { ...systemDenial, status: 429 } }, skip: false },
  { name: 'server failure', target: dm, rows: [direct], stderr: { error: { ...systemDenial, details: { statusCode: 503 } } }, skip: false },
  { name: 'conflicting retry flags', target: dm, rows: [direct], stderr: { error: systemDenial, retryable: true }, skip: false },
  { name: 'retryable', target: dm, rows: [direct], stderr: { error: { ...systemDenial, retryable: true } }, skip: false },
  { name: 'missing retry flag', target: dm, rows: [service], stderr: { error: { code: denied.server_error_code } }, skip: false },
  { name: 'unknown code', target: dm, rows: [direct], stderr: { error: { ...systemDenial, server_error_code: 'Unknown' } }, skip: false },
])('classifies DWS history stderr for $name', async ({ target, rows, stderr, skip }) => {
  const root = mkdtempSync(join(tmpdir(), 'im-stderr-'))
  const lifetime = new AbortController()
  writeFileSync(join(root, 'conversations'), JSON.stringify({ conversations: rows }) + '\n')
  writeFileSync(join(root, 'stderr'), (typeof stderr === 'string' ? stderr : JSON.stringify(stderr)) + '\n')
  const client = new Dws(historyCli, root, lifetime.signal)
  const f = await fixture(undefined, mock => {
    mock.catchUp.mockImplementation((account, _, ...args) => client.catchUp(account, [{ ...target, threads: [] }], ...args))
    Object.assign(mock, { historySkipped: client.historySkipped })
  }, false)
  try {
    const status = await vi.waitFor(() => {
      const status = f.service.status()
      if (status.historyIncomplete !== false && status.reason !== 'catchup_failed') throw new Error('Waiting for catch-up')
      return status
    }, { interval: 10, timeout: 2500 })
    expect(status.historyIncomplete).toBe(!skip)
    expect(status.reason).toBe(skip ? undefined : 'catchup_failed')
    expect(status.historySkipped).toEqual(skip ? [{ conversation: dm.id, reason: denied.server_error_code }] : undefined)
    expect(client.historySkipped).toEqual(status.historySkipped ?? [])
  } finally { lifetime.abort(); await f.close(); rmSync(root, { recursive: true, force: true }) }
})
