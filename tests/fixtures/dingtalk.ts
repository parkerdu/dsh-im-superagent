import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { sha256, type PanelProof } from '../../src/dingtalk/approval.ts'
import { Store } from '../../src/app/store.ts'
import { DingTalk } from '../../src/dingtalk/service.ts'
import type { Connection, Delivery, Incoming, StreamKind } from '../../src/dingtalk/dws.ts'
import type { Generate } from '../../src/dingtalk/memory.ts'
import type { Account, ManualInput, SendInput } from '../../src/dingtalk/types.ts'

export const account: Account = { profile: 'corp:me', userId: 'me', selfOpenDingTalkId: 'D-self', name: 'Operator', org: 'Example' }
export const panelOrigin = 'http://127.0.0.1:58199'
export const panelSecret = '27'.repeat(32)
export const approvalDigest = sha256(panelSecret)
export function testPanel(service: DingTalk): PanelProof {
  return { ...service.unlockPanel(panelOrigin, panelSecret), origin: panelOrigin }
}
export const dm = { id: 'direct-1', kind: 'dm', title: 'Alice', peerId: 'D-alice' } as const
export const group = { id: 'group-1', kind: 'group', title: 'Private group' } as const
export function event(id: string, options: { target?: typeof dm | typeof group; at?: number; own?: boolean; mention?: boolean; text?: string } = {}) {
  const target = options.target ?? dm
  return { type: target.kind === 'dm' ? 'user_im_message_receive_o2o_all' : 'user_im_message_receive_at',
    conversation_id: target.id, conversation_title: target.title, message_id: id, sender: options.own ? 'Operator' : 'Alice',
    sender_open_dingtalk_id: options.own ? account.selfOpenDingTalkId : dm.peerId, content: options.text ?? `Question ${id}`,
    timestamp: options.at ?? Date.now(), ...(options.mention === false ? { type: 'user_im_message_receive_group' } : {}) }
}
export const reply = (state: Delivery['state'], id = 'sent-1'): Delivery => state === 'delivered' ? { state, id } : { state }

export class MockDws implements Connection {
  current = account
  loggedIn = true
  readonly listeners = new Map<StreamKind, { receive: (value: unknown) => void; end: () => void }>()
  readonly account = vi.fn(async () => ({ account: this.current, loggedIn: this.loggedIn }))
  readonly catchUp = vi.fn<Connection['catchUp']>(async () => {})
  readonly directory = vi.fn<Connection['directory']>(async () => [])
  readonly recentMessages = vi.fn<Connection['recentMessages']>(async () => [])
  preview?: Connection['preview']
  describe?: Connection['describe']
  avatars?: Connection['avatars']
  readonly send = vi.fn<Connection['send']>(async (): Promise<Delivery> => reply('delivered', `sent-${this.send.mock.calls.length}`))
  readonly stream = vi.fn<Connection['stream']>((_account, kind, signal, ready, receive, lost) => new Promise(resolve => {
    const end = () => {
      this.listeners.delete(kind)
      signal.removeEventListener('abort', end)
      lost?.()
      resolve()
    }
    this.listeners.set(kind, { receive, end })
    signal.addEventListener('abort', end, { once: true })
    ready()
  }))
}

export async function fixture(generate: Generate = async task => task === 'draft' ? { text: 'Initial review text' } : { entries: [] },
  configure?: (mock: MockDws, advance: (value: number) => void) => void, wait = true, reviewTimeoutMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dingtalk-test-'))
  const db = join(dir, 'orchestrator.sqlite')
  const memory = join(dir, 'memory')
  const store = new Store(db)
  const dws = new MockDws()
  let now = Date.now()
  const time = () => now
  const advance = (value: number) => { now += value }
  configure?.(dws, advance)
  const service = new DingTalk(store.db, action => store.atomic(action), dws, generate, memory, time, 20, undefined, undefined, true, approvalDigest, 50, true, reviewTimeoutMs)
  const auth = testPanel(service)
  const send = (id: string, input: SendInput) => service.send(id, input, auth, service.approve(id, 'draft', input, auth).grant)
  const manual = (id: string, input: ManualInput) => service.manual(id, input, auth, service.approve(id, 'manual', input, auth).grant)
  service.start()
  if (wait) await vi.waitFor(() => { if (service.status().connectionState !== 'connected' || service.status().historyIncomplete) throw new Error('Mock streams are not ready') }, { interval: 5 })
  const ingest = (id: string, options: Parameters<typeof event>[1] = {}) => {
    const raw = event(id, { at: now, ...options })
    const kind = options.target?.kind === 'group' ? 'at-me' : 'all-direct'
    dws.listeners.get(kind)?.receive(raw)
  }
  const draft = (id: string = dm.id, profile = account.profile) => service.messages(id, profile).drafts.at(-1)!
  const close = async () => { await service.stop(); store.close(); rmSync(dir, { force: true, recursive: true }) }
  return { dir, db, memory, store, service, dws, time, advance, ingest, draft, close, auth, send, manual }
}

export function historical(id: string, at: number, target = dm): Incoming {
  return { conversation: target, raw: { history: id }, message: { id, at, conversation: target.id, sender: 'Alice',
    senderId: target.peerId, text: `Question ${id}`, own: false, mentioned: false } }
}
