import { execFile as execFileCb, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const execFileAsync = promisify(execFileCb)
function spawnAsync(cmd: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', status => resolve({ status, stdout, stderr }))
  })
}

async function fixture(tmp = tmpdir()) {
  const root = mkdtempSync(join(realpathSync(tmp), 'im-worktrees-'))
  const origin = join(root, 'origin'), main = join(root, 'main'), linked = join(root, 'linked')
  const home = join(root, 'home'), data = join(home, '.dsh/data/dsh-im-superagent')
  mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' }
  const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd, env, encoding: 'utf8' })).stdout.trim()
  const script = 'scripts/dsh-im-superagent'
  await git(root, 'init', '-q', '-b', 'main', origin)
  mkdirSync(join(origin, 'scripts'))
  copyFileSync(script, join(origin, script))
  await git(origin, 'add', script)
  await git(origin, 'commit', '-qm', 'base')
  await git(root, 'clone', '-q', origin, main)
  await git(main, 'worktree', 'add', '-q', '-b', 'feature', linked)
  const run = (cwd: string, args: string[], overrides = {}) =>
    spawnAsync(join(cwd, script), args, { cwd, env: { ...env, ...overrides } })
  async function success(cwd: string, ...args: string[]) {
    const result = await run(cwd, args)
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  async function denied(cwd: string, args: string[], reason: RegExp, overrides = {}) {
    const result = await run(cwd, args, overrides)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(reason)
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  return { root, origin, main, linked, home, data, git, success, denied, env, cleanup }
}

it.concurrent('deploys an unchanged checkout, verifies the live host before skipping and retries after shutdown', async () => {
  // Keep the Unix socket path below macOS sun_path. Only the external DSH service is synthetic.
  const f = await fixture('/tmp')
  try {
    const { main, origin, data, home, git, env, success, denied, root } = f
    const runtime = join(data, 'runtime'), marker = join(runtime, 'deployed-commit')
    const profile = join(runtime, 'dsh-home/profiles/im-superagent')
    const modules = join(runtime, 'runtime-host/node_modules')
    const settings = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-settings/package.json')
    const port = Number((await execFileAsync('python3', ['-c', `
import random, socket
with socket.socket() as s:
    for port in random.sample(range(30000, 40000), 20):
        try:
            s.bind(('127.0.0.1', port))
            print(port)
            break
        except OSError:
            continue
    else:
        raise SystemExit('No free test port')
`])).stdout)
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    mkdirSync(join(modules, '@deepseek-ai/dsh/lib'), { recursive: true })
    writeFileSync(join(modules, '@deepseek-ai/dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4' }))
    writeFileSync(join(modules, '@deepseek-ai/dsh/lib/bin.js'), '')
    symlinkSync(dirname(createRequire(settings).resolve('js-yaml/package.json')), join(modules, 'js-yaml'))
    const linkProfile = (...names: string[]) => writeFileSync(join(profile, 'package.json'),
      JSON.stringify({ dependencies: Object.fromEntries(names.map(name => [name, 'link:' + main])) }))
    linkProfile('dsh-im-superagent')
    writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
      { id: 'webserver', config: { host: '127.0.0.1', port } },
      { id: 'dsh-superagent', config: { dingtalkEnabled: true, stateDir: join(data, 'state'), memoryDir: join(data, 'memory') } },
    ]), { mode: 0o600 })
    copyFileSync('scripts/dsh-im-superagent-model.mjs', join(origin, 'scripts/dsh-im-superagent-model.mjs'))
    writeFileSync(join(origin, 'scripts/dsh-im-superagent-host.mjs'), `
import { chmodSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as socket } from 'node:net'
import { join } from 'node:path'
const path = join(process.env.DSH_HOME, '..', 'browser-' + process.pid + '.sock')
socket().listen(path, () => chmodSync(path, 0o600))
createServer((req, res) => {
  if (req.url !== '/orchestrator/api/dingtalk/status' || req.headers['x-orchestrator-request'] !== '1') return res.end()
  res.end(JSON.stringify({ connectionState: 'connected', historyIncomplete: existsSync(process.env.HOME + '/offline') }))
}).listen(Number(process.argv.at(-1)), '127.0.0.1')
setTimeout(() => process.exit(1), 30000).unref()
`)
    writeFileSync(join(origin, '.gitignore'), 'lib/\nnode_modules/\n')
    writeFileSync(join(origin, 'package.json'), JSON.stringify({ name: 'fixture', packageManager: 'pnpm@11.7.0', scripts: {
      build: 'mkdir -p lib && touch lib/index.js lib/client.js && echo built >> "$HOME/builds"',
    } }))
    await execFileAsync('pnpm', ['install', '--lockfile-only', '--offline'], { cwd: origin, env: { ...env, CI: '1' } })
    await git(origin, 'add', '.')
    await git(origin, 'commit', '-qm', 'isolated host')
    await git(main, 'pull', '-q', '--ff-only')
    const target = await git(main, 'rev-parse', 'HEAD')
    // Redirect the controller's main port only inside this Python process. All CLI subprocesses
    // use its regular deployment environment, real ps/lsof, private sockets and loopback HTTP.
    const sync = async (...args: string[]) => (await execFileAsync('python3', ['-c', `
import runpy, sys
entry = runpy.run_path('scripts/dsh-im-superagent')['main']
entry.__globals__['MAIN_PORT'] = ${port}
sys.exit(entry())
`, 'sync-main', ...args], { cwd: main, env: { ...env, CI: '1', npm_config_offline: 'true' }, encoding: 'utf8' })).stdout
    try {
      expect(await sync()).toContain('"loopbackListening": true')
      expect(readFileSync(marker, 'utf8').trim()).toBe(target)
      expect(statSync(marker).mode & 0o777).toBe(0o600)
      expect((await sync()).trim()).toBe('up-to-date')
      expect(readFileSync(join(home, 'builds'), 'utf8')).toBe('built\n')
      writeFileSync(marker, '0'.repeat(40))
      expect(await sync('--dry-run')).toContain('needs-deploy')
      writeFileSync(marker, target)
      writeFileSync(join(home, 'offline'), '')
      expect(await sync('--dry-run')).toContain('needs-deploy')
    } finally {
      await success(main, 'stop', '--port', String(port))
    }
    linkProfile('dsh-im-superagent', 'dsh-superagent')
    await denied(main, ['start', '--port', String(port)], /exactly one Superagent/)
    linkProfile('dsh-superagent')
    expect(await success(main, 'sync-main', '--dry-run')).toContain('needs-deploy')
    writeFileSync(join(root, 'pnpm'), '#!/bin/sh\nexit 19\n', { mode: 0o700 })
    await denied(main, ['sync-main'], /exit status 19/, { PATH: root + ':' + env.PATH })
    expect(existsSync(marker)).toBe(false)
  } finally { f.cleanup() }
}, 15000)

it.concurrent('reserves the main endpoint and tree, including environment overrides and aliases, before any runtime writes', async () => {
  const f = await fixture()
  try {
    const { root, main, linked, home, data, success, denied } = f
    expect(JSON.parse(await success(main, 'env'))).toEqual({ branch: 'main', isMainWorktree: true, port: 58199, dataDir: data })
    const isolated = JSON.parse(await success(linked, 'env'))
    expect(isolated).toMatchObject({ branch: 'feature', isMainWorktree: false })
    expect(isolated.port).toBeGreaterThanOrEqual(58200)
    expect(isolated.port).toBeLessThanOrEqual(58999)
    expect(isolated.dataDir.startsWith(data + '-worktrees/')).toBe(true)
    expect(JSON.parse(await success(linked, 'env'))).toEqual(isolated)
    expect(JSON.parse(await success(linked, 'env', '--port', '59001', '--data-dir', root + '/custom')))
      .toMatchObject({ port: 59001, dataDir: root + '/custom' })
    await denied(linked, ['start', '--port', '58199'], /58199/)
    await denied(linked, ['env'], /58199/, { DSH_IM_SUPERAGENT_PORT: '58199' })
    await denied(linked, ['restart', '--data-dir', data], /main data directory/)
    symlinkSync(data, root + '/alias')
    await denied(linked, ['env'], /main data directory/, { DSH_IM_SUPERAGENT_DATA_DIR: root + '/alias/state' })
    expect(existsSync(join(home, '.dsh'))).toBe(false)
  } finally { f.cleanup() }
})

it.concurrent('requires both the main branch and primary checkout, and refuses untracked changes before fetch', async () => {
  const f = await fixture()
  try {
    const { main, linked, origin, git, success, denied } = f
    await git(origin, 'commit', '-q', '--allow-empty', '-m', 'remote')
    const before = await git(main, 'rev-parse', 'origin/main')
    await denied(linked, ['sync-main'], /primary worktree/)
    await git(main, 'switch', '-qc', 'topic')
    await git(linked, 'switch', '-q', 'main')
    for (const cwd of [main, linked]) {
      expect(JSON.parse(await success(cwd, 'env')).port).not.toBe(58199)
      await denied(cwd, ['sync-main', '--dry-run'], /primary worktree/)
    }
    await git(linked, 'switch', '-q', 'feature')
    await git(main, 'switch', '-q', 'main')
    writeFileSync(join(main, 'untracked'), 'preserve')
    await denied(main, ['sync-main'], /clean worktree/)
    expect(await git(main, 'rev-parse', 'origin/main')).toBe(before)
    expect(await git(main, 'status', '--porcelain')).toBe('?? untracked')
  } finally { f.cleanup() }
})

it.concurrent('fetches for dry runs, distinguishes fast-forwards from divergence and leaves HEAD and runtime alone', async () => {
  const f = await fixture()
  try {
    const { main, origin, home, git, success, denied } = f
    const head = await git(main, 'rev-parse', 'HEAD')
    expect(await success(main, 'sync-main', '--dry-run')).toContain('needs-deploy')
    expect(await success(main, 'sync-main', '--force-deploy', '--dry-run')).toContain('would deploy')
    await git(origin, 'commit', '-q', '--allow-empty', '-m', 'remote')
    const target = await git(origin, 'rev-parse', 'HEAD')
    expect(await success(main, 'sync-main', '--dry-run')).toContain(`fast-forward ${head} -> ${target}`)
    expect(await git(main, 'rev-parse', 'HEAD')).toBe(head)
    await git(main, 'commit', '-q', '--allow-empty', '-m', 'local')
    const local = await git(main, 'rev-parse', 'HEAD')
    await denied(main, ['sync-main'], /Cannot fast-forward/)
    expect(await git(main, 'rev-parse', 'HEAD')).toBe(local)
    expect(existsSync(join(home, '.dsh'))).toBe(false)
  } finally { f.cleanup() }
})

it.concurrent('retries a failed build after fast-forward without requiring --force-deploy', async () => {
  const f = await fixture()
  try {
    const { root, main, origin, home, git, denied } = f
    await git(origin, 'commit', '-q', '--allow-empty', '-m', 'remote')
    // Fail only the external package-manager boundary. No host or network is needed.
    writeFileSync(join(root, 'pnpm'), '#!/bin/sh\necho "$@" >> "$HOME/commands"\nif [ "$1" = build ]; then exit 17; fi\n', { mode: 0o700 })
    const path = { PATH: root + ':' + process.env.PATH }
    await denied(main, ['sync-main'], /exit status 17/, path)
    expect(await git(main, 'rev-parse', 'HEAD')).toBe(await git(origin, 'rev-parse', 'HEAD'))
    await denied(main, ['sync-main'], /exit status 17/, path)
    expect(readFileSync(join(home, 'commands'), 'utf8')).toBe('install --frozen-lockfile\nbuild\n'.repeat(2))
    expect(existsSync(join(home, '.dsh'))).toBe(false)
  } finally { f.cleanup() }
})

it.concurrent('rejects Unicode-equivalent main paths, redirected runtime dependencies and exposed deployment records', async () => {
  const f = await fixture()
  try {
    const { root, linked, main, data, denied } = f
    const home = join(root, 'café')
    const reserved = join(home, '.dsh/data/dsh-im-superagent')
    mkdirSync(reserved, { recursive: true })
    await denied(linked, ['env', '--data-dir', reserved.normalize('NFD')], /main data directory/, { HOME: home })
    await denied(linked, ['env', '--data-dir', reserved.normalize('NFD') + '/state'], /main data directory/, { HOME: home })
    const runtime = join(data, 'runtime')
    for (const path of ['runtime-host', 'dsh-home/profiles/im-superagent/package.json', 'deployed-commit']) {
      const link = join(runtime, path)
      mkdirSync(dirname(link), { recursive: true, mode: 0o700 })
      symlinkSync(join(root, 'redirect'), link)
      await denied(main, ['env'], /redirected/)
      rmSync(link)
    }
    const marker = join(runtime, 'deployed-commit')
    writeFileSync(marker, 'unsafe')
    chmodSync(marker, 0o644)
    await denied(main, ['sync-main', '--dry-run'], /0600/)
    expect(readFileSync(marker, 'utf8')).toBe('unsafe')
  } finally { f.cleanup() }
})
