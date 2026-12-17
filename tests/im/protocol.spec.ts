import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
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
      historySkipped: [{ conversation: 'svc', reason: 'CrossOrgPermissionDenied' }] }))
    const catchUp = () => client.catchUp(account, [{ ...group, threads: [] }], 1, Date.now(), lifetime.signal, () => {})
    await expect(catchUp()).rejects.toThrow('catch-up incomplete')
    await expect(client.catchUp(account, [{ ...dm, threads: [] }], 1, Date.now(), lifetime.signal, () => {}))
      .rejects.toThrow('catch-up incomplete')
    mode('Unauthenticated')
    await expect(catchUp()).rejects.toThrow('catch-up incomplete')
    mode('ETIMEDOUT')
    f.service.refresh()
    await vi.waitFor(() => expect(f.service.status()).toMatchObject({ historyIncomplete: true, reason: 'catchup_failed' }))
    const body = '[guide](https://docs.example.test/guide)'
    expect(await client.send(account, dm, body, 'dedup')).toEqual({ state: 'delivered', id: 'received' })
    expect(JSON.parse(readFileSync(join(root, 'sent'), 'utf8'))).toMatchObject({
      args: expect.arrayContaining(['--markdown','--body-stdin','--idempotency-key','dedup']), body,
    })
  } finally { lifetime.abort(); await f.close(); rmSync(root, { recursive: true, force: true }) }
})
