import { spawn } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const manifest = require.resolve('@deepseek-ai/dsh-settings/package.json')
const yaml = createRequire(manifest)('js-yaml')
const script = fileURLToPath(new URL('../scripts/dsh-im-superagent-model.mjs', import.meta.url))
const gate = { insert: [{ id: 'im-superagent-probe-llm',
  name: fileURLToPath(new URL('../scripts/dsh-im-superagent-probe-llm.mjs', import.meta.url)) }] }

function runAsync(args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', status => resolve({ status, stdout, stderr }))
  })
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-fixture-'))
  const patch = join(dir, 'cordis.patch.yml')
  const settings = join(dir, 'settings.yaml')
  const web = { id: 'webserver', config: { host: '127.0.0.1', port: 58199 } }
  const app = { id: 'dsh-superagent', config: { dingtalkEnabled: true, dingtalkModelJobs: true,
    stateDir: join(dir, 'state'), memoryDir: join(dir, 'memory') } }
  const provider = {
    api: 'openai-completions', baseURL: 'http://127.0.0.1:12345/v1', apiKeyEnv: 'FIXTURE_REFERENCE',
    displayName: 'Fixture provider', models: [{ id: 'fixture/model', name: 'Fixture model', input: ['text', 'image'] }],
  }
  const selected = { provider: 'fixture-gateway', model: 'fixture/model' }
  const original = { 'agent-default-model': selected, 'llm-pi-ai': { providers: {
    [selected.provider]: { ...provider, apiKey: 'SYNTHETIC_IGNORED_VALUE', headers: { Authorization: 'SYNTHETIC_IGNORED_HEADER' } },
    other: { api: 'openai-completions', baseURL: 'http://localhost:12346' },
  } }, unrelated: { dummy: true } }
  writeFileSync(patch, yaml.dump([web, { id: app.id, config: { ...app.config, dingtalkModelJobs: false } },
    { id: 'llm', disabled: true }, gate, { id: 'llm-deepseek', disabled: true }, { id: 'llm-deepseek-account', disabled: true },
    { id: 'llm-pi-ai', disabled: true }]), { mode: 0o600 })
  writeFileSync(settings, yaml.dump(original), { mode: 0o600 })
  const run = (enable: boolean, operation = 'write') => runAsync(
    [script, manifest, patch, settings, enable ? 'enabled' : 'disabled', operation, String(web.config.port), dir])
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { patch, settings, web, app, provider, selected, original, run, cleanup }
}

it.concurrent('unlocks official DeepSeek models and DingTalk model jobs, opts in to local pi-ai atomically, and rolls back cleanly', async () => {
  const f = fixture()
  try {
    const old = statSync(f.patch).ino
    expect(await f.run(true, 'check')).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(statSync(f.patch).ino).toBe(old)
    expect(await f.run(true)).toMatchObject({ status: 0, stdout: '', stderr: '' })
    const enabled = readFileSync(f.patch, 'utf8')
    expect(yaml.load(enabled)).toEqual([f.web, f.app,
      { id: 'llm-pi-ai', disabled: false, config: { providers: { [f.selected.provider]: f.provider } } },
      { id: 'agent-default-model', disabled: false, config: f.selected },
    ])
    expect(enabled).not.toContain('SYNTHETIC_IGNORED')
    expect(statSync(f.patch).ino).not.toBe(old)
    expect(statSync(f.patch).mode & 0o777).toBe(0o600)
    rmSync(f.settings)
    expect(await f.run(false)).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(yaml.load(readFileSync(f.patch, 'utf8'))).toEqual([f.web, f.app,
      { id: 'llm-pi-ai', disabled: true },
    ])
    expect(statSync(f.patch).mode & 0o777).toBe(0o600)
  } finally { f.cleanup() }
})

it.concurrent('upgrades runtime-host atomically to the pinned DSH version without touching state or memory', async () => {
  const modelUrl = new URL('../scripts/dsh-im-superagent-model.mjs', import.meta.url).href
  const { PINNED_DSH_VERSION, installedDshVersion, upgradeRuntimeHost } = await import(modelUrl)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-upgrade-fixture-'))
  try {
    const runtimeDir = join(dir, 'runtime')
    const oldPkg = join(runtimeDir, 'runtime-host/node_modules/@deepseek-ai/dsh')
    mkdirSync(join(oldPkg, 'lib'), { recursive: true })
    writeFileSync(join(oldPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-alpha.2' }))
    writeFileSync(join(oldPkg, 'lib/bin.js'), '// old')
    const fakeNpm = join(dir, 'fake-npm.sh')
    writeFileSync(fakeNpm, `#!/bin/sh
set -eu
prefix=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then prefix="$2"; shift 2; else shift; fi
done
mkdir -p "$prefix/node_modules/@deepseek-ai/dsh/lib"
printf '{"name":"@deepseek-ai/dsh","version":"%s"}' "${PINNED_DSH_VERSION}" > "$prefix/node_modules/@deepseek-ai/dsh/package.json"
printf '// new' > "$prefix/node_modules/@deepseek-ai/dsh/lib/bin.js"
`, { mode: 0o700 })
    expect(installedDshVersion(runtimeDir)).toBe('0.2.1-alpha.2')
    expect(upgradeRuntimeHost({ runtimeDir, npm: fakeNpm })).toEqual({ upgraded: true, previousVersion: '0.2.1-alpha.2', version: PINNED_DSH_VERSION })
    expect(installedDshVersion(runtimeDir)).toBe(PINNED_DSH_VERSION)
    expect(upgradeRuntimeHost({ runtimeDir, npm: '/nonexistent/npm' })).toEqual({ upgraded: false, previousVersion: PINNED_DSH_VERSION, version: PINNED_DSH_VERSION })
    expect(existsSync(join(runtimeDir, 'runtime-host/node_modules/@deepseek-ai/dsh/lib/bin.js'))).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.concurrent('rejects mismatched host ports and storage paths before rewriting the patch', async () => {
  const f = fixture()
  try {
    for (const [web, app] of [
      [{ ...f.web.config, port: 58200 }, f.app.config],
      [f.web.config, { ...f.app.config, stateDir: '/other/state' }],
      [f.web.config, { ...f.app.config, memoryDir: '/other/memory' }],
    ]) {
      const previous = yaml.dump([{ id: f.web.id, config: web }, { id: f.app.id, config: app }])
      writeFileSync(f.patch, previous)
      expect((await f.run(false)).status).toBe(1)
      expect(readFileSync(f.patch, 'utf8')).toBe(previous)
    }
  } finally { f.cleanup() }
})

it.concurrent('refuses an invalid opt-in and rejects exposed or redirected profile patches without printing settings', async () => {
  const f = fixture()
  try {
    const previous = readFileSync(f.patch, 'utf8')
    writeFileSync(f.settings, 'SYNTHETIC_PARSE_MARKER: [')
    const invalid = await f.run(true)
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).not.toContain('SYNTHETIC_PARSE_MARKER')
    expect(readFileSync(f.patch, 'utf8')).toBe(previous)
    writeFileSync(f.settings, yaml.dump(f.original))
    chmodSync(f.patch, 0o644)
    expect((await f.run(true)).status).toBe(1)
    const target = f.patch + '.real'
    renameSync(f.patch, target)
    chmodSync(target, 0o600)
    symlinkSync(target, f.patch)
    expect((await f.run(false)).status).toBe(1)
    expect(readFileSync(target, 'utf8')).toBe(previous)
  } finally { f.cleanup() }
})

it.concurrent('gates both DSH stream entry points and only forwards the fixed tool-free probe', async () => {
  const moduleUrl = new URL('../scripts/dsh-im-superagent-probe-llm.mjs', import.meta.url).href
  const { default: ProbeOnlyLlm } = await import(moduleUrl)
  const { hasProbeGate, probeModel } = await import(moduleUrl + '?launcher')
  const ctx = new Context()
  await ctx.plugin(ProbeOnlyLlm)
  try {
    const calls: GenerateOptions[] = []
    class RecordingAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions) {
        calls.push(options)
        yield { type: 'text-delta', index: 0, text: 'ORBITAL' } as const
        yield { type: 'finish', reason: { kind: 'stop' } } as const
      }
    }
    const selection = { provider: 'fixture', model: 'fixture-model' }
    expect(hasProbeGate(ctx.llm)).toBe(true)
    ctx.llm.registerAdapter([selection.provider], new RecordingAdapter())
    const ordinary: GenerateOptions = { ...selection, messages: [{ role: 'user', content: [{ type: 'text', text: 'Ordinary input' }] }] }
    expect(() => ctx.llm.stream(ordinary)).toThrow('only its fixed synthetic model probe')
    const prepared = await ctx.llm.prepareCall(selection)
    expect(() => prepared.stream(ordinary)).toThrow('only its fixed synthetic model probe')
    expect(calls).toHaveLength(0)

    await expect(probeModel(ctx.llm, selection)).resolves.toBe('matched')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly the single word ORBITAL.' }] }])
    expect(calls[0]?.system).toBeUndefined()
    expect(calls[0]?.tools).toBeUndefined()
    expect(() => ctx.llm.stream(calls[0]!)).toThrow('only its fixed synthetic model probe')
  } finally {
    await ctx.fiber.dispose()
  }
})
