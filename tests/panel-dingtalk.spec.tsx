// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { account, dm, fixture, group, panelSecret, reply } from './fixtures/dingtalk.ts'
import { all, click, field, find, mount, remount, settle, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
let close: (() => Promise<void>) | undefined
afterEach(async () => { await close?.(); close = undefined })
async function chat(unlock = true) {
  const f = await fixture(async (kind, input) => kind === 'draft'
    ? { text: JSON.stringify(input).includes('Concise and direct') ? 'Short revised text' : 'Initial review text' }
    : { entries: kind === 'correction' ? [{ file: 'memory', key: 'tone', text: 'Concise and direct' }] : [] })
  close = f.close
  server.dingtalk = f.service
  f.ingest('ui')
  await f.service.idle()
  await mount()
  if (unlock) {
    await click(find(zh['ding.account'], '.ding-groups button'))
    await click(zh['ding.unlock'])
    await unlockPanel()
  }
  await click(all('.ding-conversation')[0]!)
  return f
}
const action = (label: string) => find(label, '.ding-draft button') as HTMLButtonElement
const update = async () => {
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
}
const modalButton = (label: string) => find(label, '[role="dialog"] button')
async function unlockPanel() {
  await type(field<HTMLInputElement>(zh['ding.approvalSecret']), panelSecret)
  await click(modalButton(zh['ding.unlock']))
}

it.each(['fresh', 'legacy Overview'])('opens DingTalk on %s, keeps Overview second, and restores an explicit Overview selection', async initial => {
  const routeKey = 'dsh-superagent/route'
  if (initial === 'legacy Overview') sessionStorage.setItem(routeKey, JSON.stringify({ route: { page: 'overview' }, stack: [] }))
  await mount(en)
  expect(JSON.parse(sessionStorage.getItem(routeKey)!)).toMatchObject({ version: 1, route: { page: 'im', query: { channel: 'dingtalk' } } })
  expect(server.requests.some(request => request.path === 'overview')).toBe(false)
  expect(tab('IM').getAttribute('aria-selected')).toBe('true')
  expect(all('[role="tab"]').slice(0, 2).map(element => element.textContent)).toEqual(['IM', 'Overview'])
  expect(all('.dt-page--chat-workspace')).toHaveLength(1)
  await click(tab('Overview'))
  expect(all('.dt-page--chat-workspace')).toHaveLength(0)
  expect(JSON.parse(sessionStorage.getItem(routeKey)!)).toMatchObject({ version: 1, route: { page: 'overview' } })
  const overviewReads = server.requests.filter(request => request.path === 'overview').length
  expect(overviewReads).toBeGreaterThan(0)
  await remount(en)
  expect(tab('Overview').getAttribute('aria-selected')).toBe('true')
  expect(server.requests.filter(request => request.path === 'overview').length).toBeGreaterThan(overviewReads)
})

it('opens directory history and refreshes it independently of directory refresh and local read state', async () => {
  const f = await fixture(undefined, dws => dws.directory.mockResolvedValue([{ ...group, updatedAt: Date.now() }]))
  close = f.close
  server.dingtalk = f.service
  const history = Promise.withResolvers<Awaited<ReturnType<typeof f.dws.recentMessages>>>()
  f.dws.recentMessages.mockReturnValueOnce(history.promise)
  await mount()
  await click(zh['ding.refreshDirectory'])
  expect(f.dws.directory).toHaveBeenCalledTimes(2)
  await click(all('.ding-conversation')[0]!)
  expect(text()).toContain(zh['ding.historyLoading'])
  history.resolve([{ id: 'view-only', conversation: group.id, at: f.time(), sender: 'Fixture sender', senderId: 'fixture-peer',
    text: 'Fixture read-only history', own: false, mentioned: false }])
  await settle()
  expect(text()).toContain('Fixture read-only history')
  expect(text()).not.toContain(zh['ding.historyLoading'])
  f.dws.recentMessages.mockRejectedValueOnce(new Error('fixture connection failure'))
  await click(all('.ding-chat-menu summary')[0]!)
  await click(zh['ding.refreshChat'])
  expect(text()).toContain(zh['ding.historyFailed'])
  expect(text()).toContain('Fixture read-only history')
  expect(text()).not.toContain(zh['ding.sendFailed'])
  expect(f.dws.recentMessages).toHaveBeenCalledTimes(2)
  expect(server.requests.some(request => request.path.endsWith('/mark'))).toBe(false)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('uses four independent buttons, sends a plain edited draft and preserves input through a refresh', async () => {
  const f = await chat()
  expect(all('.ding-draft-actions button').map(button => button.textContent)).toEqual(['确认发送', '编辑', '矫正', '关闭'])
  expect(tab('IM1')).toBeDefined()
  await click(action(zh['ding.edit']))
  const editor = field<HTMLTextAreaElement>(zh['ding.editText'])
  await type(editor, 'New **plain** text')
  await update()
  expect(editor.value).toBe('New **plain** text')
  await click(action(zh.close))
  expect(text()).toContain(zh['ding.confirmClose'])
  await click(modalButton(zh.cancel))
  expect(editor.value).toBe('New **plain** text')
  await click(action(zh['ding.revert']))
  expect(editor.value).toBe('Initial review text')
  await type(editor, 'New **plain** text')
  await click(action(zh['ding.sendEdited']))
  expect(f.dws.send.mock.calls[0]?.[2]).toBe('New **plain** text')
  await f.service.idle()
  expect(text()).toContain(zh['ding.editedSent'])
  expect(all('.ding-message[data-own="true"]')).toHaveLength(1)
  expect(f.service.memoryView(dm.id, account.profile).jobs).toContainEqual(expect.objectContaining({ kind: 'edited' }))
})

it('disables sends while offline, prompts for new context, and retries only a definite failure', async () => {
  const f = await chat()
  f.dws.loggedIn = false
  f.service.refresh()
  await vi.waitFor(() => expect(f.service.status().loggedIn).toBe(false))
  await update()
  expect(action(zh['ding.send']).disabled).toBe(true)
  expect(action(zh['ding.send']).title).toBe(zh['ding.error.offline'])
  expect(action(zh['ding.correct']).disabled).toBe(false)
  await click(action(zh['ding.edit']))
  expect(action(zh['ding.sendEdited']).disabled).toBe(true)
  expect(action(zh['ding.sendEdited']).title).toBe(zh['ding.error.offline'])
  await click(action(zh.cancel))
  const manual = field<HTMLTextAreaElement>(zh['ding.compose']).closest('form')!.querySelector<HTMLButtonElement>('[type=submit]')!
  expect(manual.disabled).toBe(true)
  expect(manual.title).toBe(zh['ding.error.offline'])
  f.dws.loggedIn = true
  await vi.waitFor(() => expect(f.service.status().connectionState).toBe('connected'))
  f.advance(800)
  f.ingest('newer')
  await f.service.idle()
  await update()
  expect(manual.hasAttribute('title')).toBe(false)
  const old = all('.ding-draft[data-state="stale_pending"]')[0]!
  await click(old.querySelector<HTMLButtonElement>('button.dt-btn-primary')!)
  expect(text()).toContain(zh['ding.confirmStale'])
  expect(f.dws.send).not.toHaveBeenCalled()
  await click(modalButton(zh.cancel))
  expect(f.dws.send).not.toHaveBeenCalled()
  await click(old.querySelector<HTMLButtonElement>('button.dt-btn-primary')!)
  f.dws.send.mockResolvedValueOnce(reply('failed'))
  await click(modalButton(zh.confirm))
  expect(text()).toContain(zh['ding.sendFailed'])
  await click(action(zh['ding.retrySend']))
  await click(modalButton(zh.confirm))
  expect(f.dws.send).toHaveBeenCalledTimes(2)
  expect(all('.ding-message[data-own="true"]')).toHaveLength(1)
})

it('shows a 409 without discarding the editor and blocks a blind submit against a newer revision', async () => {
  const f = await chat()
  await click(action(zh['ding.edit']))
  const editor = field<HTMLTextAreaElement>(zh['ding.editText'])
  await type(editor, 'unsaved input')
  const draft = f.draft()
  f.service.regenerate(draft.id, account.profile, draft.revision)
  await f.service.idle()
  await click(action(zh['ding.sendEdited']))
  expect(text()).toContain(zh['ding.error.conflict'])
  expect(field<HTMLTextAreaElement>(zh['ding.editText']).value).toBe('unsaved input')
  expect(action(zh['ding.sendEdited']).disabled).toBe(true)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('retains unsaved correction on polling, confirms closing, supports undo, and keeps a case-only correction out of shared memory', async () => {
  const f = await chat()
  await click(action(zh['ding.correct']))
  const editor = field<HTMLTextAreaElement>(zh['ding.feedback'])
  await type(editor, 'Concise and direct please')
  await update()
  expect(field<HTMLTextAreaElement>(zh['ding.feedback']).value).toBe('Concise and direct please')
  await click(action(zh.close))
  expect(text()).toContain(zh['ding.confirmClose'])
  await click(modalButton(zh.cancel))
  expect(field<HTMLTextAreaElement>(zh['ding.feedback']).value).toBe('Concise and direct please')
  await click(action(zh.close))
  await click(modalButton(zh.confirm))
  expect(all('.ding-draft')).toHaveLength(0)
  expect(text()).toContain(zh['ding.dismissed'])
  await click(zh['ding.undo'])
  expect(all('.ding-draft')).toHaveLength(1)
  expect(f.service.memoryView(dm.id, account.profile).jobs.some(job => job.kind === 'correction')).toBe(false)
  await click(action(zh['ding.correct']))
  await type(field<HTMLTextAreaElement>(zh['ding.feedback']), 'Concise and direct please')
  await click(action(zh['ding.submitCorrection']))
  await f.service.idle()
  await update()
  expect(text()).toContain('Short revised text')
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(text()).toContain('仅修正本条')
  expect(f.service.memories.state('dingtalk:default').revision).toBe(0)
})

it('sends manual text explicitly and renders unknown delivery without any retry button', async () => {
  const f = await chat()
  f.dws.send.mockResolvedValueOnce(reply('unknown'))
  await type(field<HTMLTextAreaElement>(zh['ding.compose']), 'Literal *manual* text')
  await click(find(zh['ding.manualSend'], '.ding-composer button'))
  expect(f.dws.send.mock.calls[0]?.[2]).toBe('Literal *manual* text')
  expect(text()).toContain(zh['ding.sendUnknown'])
  expect((find(zh['ding.manualSend'], '.ding-composer button') as HTMLButtonElement).disabled).toBe(true)
  expect(all('.ding-composer button').some(button => button.textContent === zh['ding.retrySend'])).toBe(false)
})

it.each([['Chinese', zh], ['English', en]] as const)('blocks click and Enter without a DM peer and shows the %s explanation', async (_locale, dictionary) => {
  const f = await fixture(undefined, dws => dws.directory.mockResolvedValue([
    { id: dm.id, kind: 'dm', title: dm.title, peerId: ' \t', updatedAt: Date.now() },
  ]))
  close = f.close
  server.dingtalk = f.service
  await mount(dictionary)
  await click(all('.ding-conversation')[0]!)
  const composer = field<HTMLTextAreaElement>(dictionary['ding.compose']!)
  const send = find(dictionary['ding.manualSend']!, '.ding-composer button') as HTMLButtonElement
  await type(composer, 'Retained synthetic text')
  expect(send.disabled).toBe(true)
  expect(send.title).toBe(dictionary['ding.peerIdRequiredTitle'])
  const hint = all('.ding-composer [role="status"]')[0]!
  expect(hint.querySelector('strong')?.textContent).toBe(dictionary['ding.peerIdRequiredTitle'])
  expect(hint.textContent).toContain(dictionary['ding.error.peerIdRequired'])
  await click(send)
  await act(async () => { composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  await settle()
  expect(composer.value).toBe('Retained synthetic text')
  expect(all('[role="dialog"]')).toHaveLength(0)
  expect(server.requests.some(({ path }) => /\/(?:approval|send|unlock)$/.test(path))).toBe(false)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('localizes a server-side peer change and restores the retained Composer with a quote or a live peer', async () => {
  const f = await chat()
  const composer = field<HTMLTextAreaElement>(zh['ding.compose'])
  const send = find(zh['ding.manualSend'], '.ding-composer button') as HTMLButtonElement
  const message = 'Retained through the peer change'
  await type(composer, message)
  expect(send.disabled).toBe(false)
  expect(server.requests.some(({ path }) => path === `im/dingtalk/conversations/${dm.id}/mark`)).toBe(true)
  const conversations = f.service.conversations()
  const staleList = vi.spyOn(f.service, 'conversations').mockReturnValue(conversations)
  f.store.db.prepare('UPDATE dt_conversation SET peerId=? WHERE profile=? AND id=?').run(' \t', account.profile, dm.id)
  await click(send)
  expect(all('.ding-composer [role="alert"]')[0]?.textContent).toContain(zh['ding.error.peerIdRequired'])
  expect(send.disabled).toBe(true)
  expect(composer.value).toBe(message)
  expect(server.requests.filter(({ path }) => path.endsWith('/approval'))).toHaveLength(1)
  expect(server.requests.filter(({ path }) => path.endsWith('/send'))).toHaveLength(0)
  expect(f.dws.send).not.toHaveBeenCalled()
  staleList.mockRestore()
  await update()
  expect(send.disabled).toBe(true)
  await click(zh['ding.reply'])
  expect(send.disabled).toBe(false)
  expect(text()).not.toContain(zh['ding.error.peerIdRequired'])
  await click(find(zh.close, '.ding-compose-quote button'))
  expect(send.disabled).toBe(true)
  expect(composer.value).toBe(message)
  f.advance(1000)
  f.ingest('peer-backfill')
  await f.service.idle()
  await update()
  expect(send.disabled).toBe(false)
  expect(text()).not.toContain(zh['ding.error.peerIdRequired'])
  expect(composer.value).toBe(message)
  await click(send)
  expect(f.dws.send.mock.calls.map(([, target, text, , quote]) => [target.peerId, text, quote])).toEqual([[dm.peerId, message, undefined]])
})

it('opens the shared unlock dialog for a manual send and preserves the text without an error after Cancel', async () => {
  const f = await chat(false)
  const message = 'Keep this message until sending is unlocked'
  const composer = field<HTMLTextAreaElement>(zh['ding.compose'])
  await type(composer, message)
  await click(find(zh['ding.manualSend'], '.ding-composer button'))
  expect(all('.ding-composer [role="alert"]')).toHaveLength(0)
  const password = field<HTMLInputElement>(zh['ding.approvalSecret'])
  const dialog = all('[role="dialog"]')[0]!
  expect(dialog.classList.contains('ding-modal')).toBe(true)
  expect(dialog.parentElement?.parentElement).toBe(document.body)
  expect(document.querySelector('.ding-workspace')?.contains(dialog)).toBe(false)
  expect(password.parentElement?.classList.contains('dt-input')).toBe(true)
  expect(password.type).toBe('password')
  expect(password.autocomplete).toBe('off')
  expect(document.activeElement).toBe(password)
  await type(password, 'synthetic canceled input')
  await click(find(zh.cancel, '[role="dialog"] .dt-modal-footer button'))
  expect(all('[role="dialog"]')).toHaveLength(0)
  expect(composer.value).toBe(message)
  expect(all('.ding-composer [role="alert"]')).toHaveLength(0)
  expect(all('.ding-composer button').some(button => button.textContent === zh['ding.retrySend'])).toBe(false)
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(server.requests.some(({ path }) => path === 'im/dingtalk/panel/unlock' || path.endsWith('/send'))).toBe(false)

  await click(find(zh['ding.manualSend'], '.ding-composer button'))
  expect(field<HTMLInputElement>(zh['ding.approvalSecret']).value).toBe('')
  await unlockPanel()
  expect(f.dws.send).not.toHaveBeenCalled()
  f.dws.send.mockResolvedValueOnce(reply('failed'))
  await click(find(zh['ding.manualSend'], '.ding-composer button'))
  expect(text()).toContain(zh['ding.sendFailed'])
  f.advance(8 * 60 * 60 * 1000)
  await click(find(zh['ding.retrySend'], '.ding-composer button'))
  await click(modalButton(zh.cancel))
  expect(all('.ding-composer [role="alert"]')).toHaveLength(0)
  expect(composer.value).toBe(message)
  expect(f.dws.send).toHaveBeenCalledTimes(1)
  await click(find(zh['ding.manualSend'], '.ding-composer button'))
  await unlockPanel()
  await click(find(zh['ding.manualSend'], '.ding-composer button'))
  expect(f.dws.send).toHaveBeenCalledTimes(2)
  expect(f.dws.send.mock.calls[0]?.[3]).toBe(f.dws.send.mock.calls[1]?.[3])
  expect(composer.value).toBe('')
})

it('shows failed and blocked memory jobs in both the groups and the footer', async () => {
  const f = await chat()
  vi.spyOn(f.service, 'jobsSummary').mockReturnValue({ queued: 1, running: 1, failed: 2, blocked: 3 })
  await update()
  const groupButton = document.querySelector(`.ding-groups button[aria-label="${zh['ding.memoryLibrary']}"]`)
  expect(groupButton?.querySelector('.ding-group-count')?.textContent).toBe('5')
  const footer = document.querySelector('.ding-status button')
  expect(footer?.textContent).toBe(zh['ding.memoryFailed'].replace('{count}', '5'))
  expect(footer?.getAttribute('data-error')).toBe('true')
})

it('disables draft actions while one explicit send is still in flight', async () => {
  const f = await chat()
  const delivery = Promise.withResolvers<ReturnType<typeof reply>>()
  f.dws.send.mockImplementationOnce(async () => delivery.promise)
  const send = action(zh['ding.send'])
  try {
    await act(async () => { send.click(); send.click() })
    expect(f.dws.send).toHaveBeenCalledTimes(1)
    expect(action(zh['ding.state.sending']).disabled).toBe(true)
    expect(action(zh['ding.edit']).disabled).toBe(true)
  } finally {
    await act(async () => { delivery.resolve(reply('delivered')) })
  }
  await settle()
  expect(all('.ding-message[data-own="true"]')).toHaveLength(1)
})

const escape = async (target: EventTarget = document) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await settle()
}
const outside = async () => {
  await act(async () => { all('.ding-chat-head')[0]!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
  await settle()
}

it('protects dirty editors through Escape, layered dismissals, conversation switches and a changed revision', async () => {
  const f = await chat()
  f.advance(1000)
  f.ingest('other', { target: group })
  await f.service.idle()
  await update()
  await click(action(zh['ding.correct']))
  const feedback = field<HTMLTextAreaElement>(zh['ding.feedback'])
  await type(feedback, 'Keep this correction')
  await click(find(zh['ding.account'], '.ding-groups button'))
  await escape(feedback)
  expect(all('.ding-account-popover')).toHaveLength(0)
  expect(all('[role="dialog"]')).toHaveLength(0)
  expect(feedback.value).toBe('Keep this correction')
  await escape(feedback)
  expect(text()).toContain(zh['ding.confirmDiscard'])
  await escape()
  expect(feedback.value).toBe('Keep this correction')
  const alice = all('.ding-conversation').find(button => button.querySelector('strong')?.textContent === dm.title)!
  const other = all('.ding-conversation').find(button => button.querySelector('strong')?.textContent === group.title)!
  await type(field<HTMLTextAreaElement>(zh['ding.compose']), 'Keep this separate message')
  await click(other)
  expect(field<HTMLTextAreaElement>(zh['ding.compose']).value).toBe('')
  await click(alice)
  expect(field<HTMLTextAreaElement>(zh['ding.feedback']).value).toBe('Keep this correction')
  expect(field<HTMLTextAreaElement>(zh['ding.compose']).value).toBe('Keep this separate message')
  const draft = f.draft()
  f.service.regenerate(draft.id, account.profile, draft.revision)
  await f.service.idle()
  await update()
  expect(action(zh['ding.submitCorrection']).disabled).toBe(true)
  expect(field<HTMLTextAreaElement>(zh['ding.feedback']).value).toBe('Keep this correction')
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('closes both menus and the settings drawer through their own dismissal controls', async () => {
  await chat()
  const accountButton = find(zh['ding.account'], '.ding-groups button')
  const more = all('.ding-chat-menu summary')[0]!
  await click(accountButton)
  await outside()
  expect(all('.ding-account-popover')).toHaveLength(0)
  await click(accountButton)
  await click(zh['ding.refreshStatus'])
  expect(all('.ding-account-popover')).toHaveLength(0)
  await click(more)
  await outside()
  expect(all('.ding-chat-menu[open]')).toHaveLength(0)
  await click(more)
  await escape()
  expect(all('.ding-chat-menu[open]')).toHaveLength(0)
  await click(more)
  await click(zh['ding.refreshChat'])
  expect(all('.ding-chat-menu[open]')).toHaveLength(0)
  await click(find('工作台设置', '.ding-chat-head button'))
  expect(all('[data-testid=ding-settings-drawer]')).toHaveLength(1)
  await click(find('关闭', '.dt-right-head button'))
  expect(all('.dt-right')).toHaveLength(0)
  await click(find('工作台设置', '.ding-chat-head button'))
  expect(all('[data-testid=ding-settings-drawer]')).toHaveLength(1)
  await escape()
  expect(all('.dt-right')).toHaveLength(0)
})

it('requires a new send click after entering the operator secret and requests a grant before sending', async () => {
  const f = await chat(false)
  await click(action(zh['ding.send']))
  expect(all('[role="dialog"]')).toHaveLength(1)
  expect(f.dws.send).not.toHaveBeenCalled()
  await unlockPanel()
  expect(f.dws.send).not.toHaveBeenCalled()
  await click(action(zh['ding.send']))
  expect(f.dws.send).toHaveBeenCalledTimes(1)
  const writes = server.requests.filter(({ path }) => /dingtalk\/drafts\/.*\/(?:approval|send)$/.test(path))
  expect(writes.map(({ path }) => path.split('/').at(-1))).toEqual(['approval', 'approval', 'send'])
  expect(writes[2]?.body).toEqual(expect.objectContaining({ grant: expect.any(String) }))
})

it('filters all desktop groups and preserves global badge counts while searching', async () => {
  const f = await fixture(undefined, dws => dws.directory.mockResolvedValue([
    { ...dm, updatedAt: Date.now() }, { ...group, updatedAt: Date.now() },
  ]))
  close = f.close
  server.dingtalk = f.service
  f.ingest('private-alert', { target: group })
  f.service.mark(group.id, account.profile, true, false)
  await f.service.idle()
  await mount()
  const filter = (label: string) => find(label, '.ding-groups button')
  const titles = () => all('.ding-conversation strong').map(item => item.textContent)
  expect(titles()).toEqual([group.title, dm.title])
  expect(all('.ding-group-button')).toHaveLength(7)
  expect(all('.ding-group-scroll > hr.ding-group-divider')).toHaveLength(1)
  for (const label of ['ding.filter.pinned', 'ding.filter.unread', 'ding.filter.mention', 'ding.filter.group', 'ding.filter.review'] as const) {
    const button = filter(zh[label])
    await click(button)
    expect(titles()).toEqual([group.title])
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(all('.ding-list-head h2')[0]?.textContent).toBe(zh[label])
  }
  await click(filter(zh['ding.filter.dm']))
  expect(titles()).toEqual([dm.title])
  await click(filter(zh['ding.filter.all']))
  expect(titles()).toEqual([group.title, dm.title])
  await type(all('.ding-directory-controls input')[0] as HTMLInputElement, dm.title)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 220)) })
  await settle()
  expect(titles()).toEqual([dm.title])
  expect(filter(zh['ding.filter.unread']).querySelector('.ding-group-count')?.textContent).toBe('1')
})

it('exposes rail labels, an independently truncated mention preview, and a keyboard-focusable quote action', async () => {
  const f = await fixture()
  close = f.close
  server.dingtalk = f.service
  f.ingest('quote-fixture', { target: group, text: 'A longer synthetic message for the list preview and quote action' })
  await f.service.idle()
  await mount(en)
  const search = all('.ding-directory-controls input')[0] as HTMLInputElement
  expect([search.placeholder, search.getAttribute('aria-label')]).toEqual(['Search', 'Search'])
  const filter = find(en['ding.filter.mention'], '.ding-groups button')
  expect(filter.title).toBe(en['ding.filter.mention'])
  expect(filter.getAttribute('aria-label')).toBe(en['ding.filter.mention'])
  expect(all('.ding-mention')[0]?.textContent).toBe('@Me')
  expect(all('.ding-mention + .ding-preview')[0]?.textContent).toContain('synthetic message')
  await click(all('.ding-conversation')[0]!)
  const quote = find('Quote reply', '.ding-message .ding-reply')
  quote.focus()
  expect(document.activeElement).toBe(quote)
  expect(quote.closest('.ding-bubble-foot')).toBeNull()
  await click(quote)
  expect(all('.ding-compose-quote')[0]?.textContent).toContain('synthetic message')
  expect(find('Send', '.ding-compose-foot button')).toHaveProperty('disabled', true)
  expect(f.dws.send).not.toHaveBeenCalled()
})

it('keeps Enter during IME composition inside the composer', async () => {
  const f = await chat(false)
  const composer = field<HTMLTextAreaElement>(zh['ding.compose'])
  expect(composer.placeholder).toBe(zh['ding.composeTo'].replace('{name}', dm.title))
  await type(composer, 'Synthetic input')
  await act(async () => {
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
  })
  await settle()
  expect(composer.value).toBe('Synthetic input')
  expect(f.dws.send).not.toHaveBeenCalled()
  expect(server.requests.some(request => request.path.endsWith('/approval'))).toBe(false)
})
