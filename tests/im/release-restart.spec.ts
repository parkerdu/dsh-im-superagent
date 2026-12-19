import { expect, it, vi } from 'vitest'
import { DingTalk } from '../../src/dingtalk/service.ts'
import { Store } from '../../src/app/store.ts'
import { account, approvalDigest, dm, fixture, group } from '../fixtures/dingtalk.ts'

it('reopens durable policy but never restores a send session or replays drafts after restart', async () => {
  const f = await fixture()
  const { profile } = account
  let reopened: Store | undefined, next: DingTalk | undefined
  try {
    f.ingest('first')
    f.ingest('second', { target: group })
    await f.service.idle()
    const before = f.service.releases
    before.change(profile, { globalEnabled: true }, true, f.auth)
    before.set(profile, dm.id, true, true, f.auth)
    before.set(profile, group.id, false, false)
    const saved = { globalEnabled: true, whitelist: [dm.id], blacklist: [group.id] }
    expect(before.settings().releasePolicy).toEqual(saved)
    await f.service.stop()
    const store = reopened = new Store(f.db)
    next = new DingTalk(store.db, work => store.atomic(work), f.dws, async kind =>
      kind === 'draft' ? { text: 'Reviewed' } : { entries: [] }, f.memory, f.time, 50, undefined, undefined, true, approvalDigest)
    next.start()
    await vi.waitFor(() => expect(next!.status().historyIncomplete).toBe(false), { interval: 5 })
    expect(next.releases.settings()).toEqual({ releasePolicy: saved, releasePaused: true, releases: [] })
    f.advance(1)
    f.ingest('before-resume')
    await next.idle()
    expect(f.dws.send).not.toHaveBeenCalled()
    expect(() => next!.releases.change(profile, { resume: true }, true)).toThrow()
    next.releases.change(profile, { resume: true }, true, f.auth)
    f.advance(1)
    f.ingest('after-resume')
    f.ingest('blocked', { target: group })
    await next.idle()
    expect(f.dws.send).toHaveBeenCalledTimes(1)
    expect(f.dws.send.mock.calls[0]?.[4]).toBe('after-resume')
    expect(next.messages(group.id, profile).drafts.at(-1)?.state).toBe('pending_review')
  } finally {
    await next?.stop()
    reopened?.close()
    await f.close()
  }
})

it('keeps emergency stop latched with an empty policy and resolves conflicting stored rules in favor of review', async () => {
  const f = await fixture()
  const { profile } = account
  try {
    f.ingest('prior')
    await f.service.idle()
    const { releases } = f.service
    releases.stop()
    expect(() => releases.set(profile, dm.id, true, true, f.auth)).toThrow()
    releases.change(profile, { resume: true }, true, f.auth)
    releases.change(profile, { globalEnabled: true }, true, f.auth)
    const conflicting = { globalEnabled: true, whitelist: [dm.id], blacklist: [dm.id] }
    f.store.db.prepare('UPDATE im_settings SET value=? WHERE key=?').run(JSON.stringify(conflicting), 'release:' + profile)
    expect(releases.settings().releasePolicy).toEqual({ ...conflicting, whitelist: [] })
    expect(releases.list()).toEqual([])
    f.advance(1)
    f.ingest('denied')
    await f.service.idle()
    expect(f.draft().state).toBe('pending_review')
    expect(f.dws.send).not.toHaveBeenCalled()
  } finally { await f.close() }
})

it('does not reinstate an in-flight automatic send after a blacklist round trip', async () => {
  const f = await fixture()
  const { profile } = account
  const { releases } = f.service
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  try {
    f.ingest('prior')
    await f.service.idle()
    releases.change(profile, { globalEnabled: true }, true, f.auth)
    const original = f.service.memories.listHardGuards.bind(f.service.memories)
    let checks = 0
    vi.spyOn(f.service.memories, 'listHardGuards').mockImplementation(async () => {
      if (++checks === 2) { started.resolve(); await resume.promise }
      return original()
    })
    f.advance(1)
    f.ingest('late')
    await started.promise
    releases.change(profile, { id: dm.id, rule: 'blacklist' }, false)
    releases.change(profile, { id: dm.id, rule: 'inherit' }, true, f.auth)
    resume.resolve()
    await f.service.idle()
    expect(f.draft().state).toBe('pending_review')
    expect(f.dws.send).not.toHaveBeenCalled()
  } finally { resume.resolve(); await f.close() }
})
