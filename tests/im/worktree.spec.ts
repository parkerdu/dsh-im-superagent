import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'im-worktrees-'))
  roots.push(root)
  const origin = join(root, 'origin'), main = join(root, 'main'), linked = join(root, 'linked')
  const home = join(root, 'home'), data = join(home, '.dsh/data/dsh-im-superagent')
  mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const script = 'scripts/dsh-im-superagent'
  git(root, 'init', '-q', '-b', 'main', origin)
  mkdirSync(join(origin, 'scripts'))
  copyFileSync(script, join(origin, script))
  git(origin, 'add', script)
  git(origin, 'commit', '-qm', 'base')
  git(root, 'clone', '-q', origin, main)
  git(main, 'worktree', 'add', '-q', '-b', 'feature', linked)
  const run = (cwd: string, args: string[], overrides = {}) =>
    spawnSync(join(cwd, script), args, { cwd, env: { ...env, ...overrides }, encoding: 'utf8' })
  function success(cwd: string, ...args: string[]) {
    const result = run(cwd, args)
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  function denied(cwd: string, args: string[], reason: RegExp, overrides = {}) {
    const result = run(cwd, args, overrides)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(reason)
  }
  return { root, origin, main, linked, home, data, git, success, denied }
}

it('reserves the main endpoint and tree, including environment overrides and aliases, before any runtime writes', () => {
  const { root, main, linked, home, data, success, denied } = fixture()
  expect(JSON.parse(success(main, 'env'))).toEqual({ branch: 'main', isMainWorktree: true, port: 58199, dataDir: data })
  const isolated = JSON.parse(success(linked, 'env'))
  expect(isolated).toMatchObject({ branch: 'feature', isMainWorktree: false })
  expect(isolated.port).toBeGreaterThanOrEqual(58200)
  expect(isolated.port).toBeLessThanOrEqual(58999)
  expect(isolated.dataDir.startsWith(data + '-worktrees/')).toBe(true)
  expect(JSON.parse(success(linked, 'env'))).toEqual(isolated)
  expect(JSON.parse(success(linked, 'env', '--port', '59001', '--data-dir', root + '/custom')))
    .toMatchObject({ port: 59001, dataDir: root + '/custom' })
  denied(linked, ['start', '--port', '58199'], /58199/)
  denied(linked, ['env'], /58199/, { DSH_IM_SUPERAGENT_PORT: '58199' })
  denied(linked, ['restart', '--data-dir', data], /main data directory/)
  symlinkSync(data, root + '/alias')
  denied(linked, ['env'], /main data directory/, { DSH_IM_SUPERAGENT_DATA_DIR: root + '/alias/state' })
  expect(existsSync(join(home, '.dsh'))).toBe(false)
})

it('requires both the main branch and primary checkout, and refuses untracked changes before fetch', () => {
  const { main, linked, origin, git, success, denied } = fixture()
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'remote')
  const before = git(main, 'rev-parse', 'origin/main')
  denied(linked, ['sync-main'], /primary worktree/)
  git(main, 'switch', '-qc', 'topic')
  git(linked, 'switch', '-q', 'main')
  for (const cwd of [main, linked]) {
    expect(JSON.parse(success(cwd, 'env')).port).not.toBe(58199)
    denied(cwd, ['sync-main', '--dry-run'], /primary worktree/)
  }
  git(linked, 'switch', '-q', 'feature')
  git(main, 'switch', '-q', 'main')
  writeFileSync(join(main, 'untracked'), 'preserve')
  denied(main, ['sync-main'], /clean worktree/)
  expect(git(main, 'rev-parse', 'origin/main')).toBe(before)
  expect(git(main, 'status', '--porcelain')).toBe('?? untracked')
})

it('fetches for dry runs, distinguishes fast-forwards from divergence and leaves HEAD and runtime alone', () => {
  const { main, origin, home, git, success, denied } = fixture()
  const head = git(main, 'rev-parse', 'HEAD')
  expect(success(main, 'sync-main', '--dry-run')).toContain('up-to-date')
  expect(success(main, 'sync-main')).toContain('up-to-date')
  expect(success(main, 'sync-main', '--force-deploy', '--dry-run')).toContain('would deploy')
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'remote')
  const target = git(origin, 'rev-parse', 'HEAD')
  expect(success(main, 'sync-main', '--dry-run')).toContain(`fast-forward ${head} -> ${target}`)
  expect(git(main, 'rev-parse', 'HEAD')).toBe(head)
  git(main, 'commit', '-q', '--allow-empty', '-m', 'local')
  const local = git(main, 'rev-parse', 'HEAD')
  denied(main, ['sync-main'], /Cannot fast-forward/)
  expect(git(main, 'rev-parse', 'HEAD')).toBe(local)
  expect(existsSync(join(home, '.dsh'))).toBe(false)
})

it('fast-forwards for real and stops at a failed frozen install, including a forced retry', () => {
  const { root, main, origin, home, git, denied } = fixture()
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'remote')
  // Fail only the external package-manager boundary. No host or network is needed.
  writeFileSync(join(root, 'pnpm'), '#!/bin/sh\necho "$@" >> "$HOME/commands"\nexit 17\n', { mode: 0o700 })
  const path = { PATH: root + ':' + process.env.PATH }
  denied(main, ['sync-main'], /exit status 17/, path)
  expect(git(main, 'rev-parse', 'HEAD')).toBe(git(origin, 'rev-parse', 'HEAD'))
  denied(main, ['sync-main', '--force-deploy'], /exit status 17/, path)
  expect(readFileSync(join(home, 'commands'), 'utf8')).toBe('install --frozen-lockfile\n'.repeat(2))
  expect(existsSync(join(home, '.dsh'))).toBe(false)
})
