import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const PINNED_DSH_VERSION = '0.3.0-rc.4'
const pi = 'llm-pi-ai'
const defaultModel = 'agent-default-model'
const app = 'dsh-superagent'
const unlockedIds = new Set([pi, defaultModel, 'llm', 'llm-deepseek', 'llm-deepseek-account'])
export const guardedLlmId = 'im-superagent-probe-llm'
export const guardedLlm = fileURLToPath(new URL('./dsh-im-superagent-probe-llm.mjs', import.meta.url))
const modelFields = ['id', 'name', 'api', 'reasoning', 'input', 'cost', 'contextWindow', 'maxTokens', 'compat']
const isName = value => typeof value === 'string' && /^[\w.-]+$/.test(value) && value !== '__proto__'

function privateConfig(path, read) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
      throw new Error('The dedicated profile patch must be a regular file owned by the current user with mode 0600.')
    }
    return read(file)
  } finally { closeSync(file) }
}

function modelConfig(settings) {
  const selected = settings?.[defaultModel]
  if (!isName(selected?.provider) || typeof selected.model !== 'string' || !selected.model) {
    throw new Error('Configure a local DSH default provider and model before opting in.')
  }
  const provider = settings?.[pi]?.providers?.[selected.provider]
  if (provider?.api !== 'openai-completions' || !Array.isArray(provider.models) ||
      !provider.models.some(model => model?.id === selected.model)) {
    throw new Error('The local default model must belong to an explicitly configured openai-completions provider.')
  }
  let endpoint
  try { endpoint = new URL(provider.baseURL) } catch { throw new Error('The local provider needs an HTTP(S) base URL.') }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('The local provider base URL must use HTTP(S) and contain no embedded credentials or parameters.')
  }
  const ref = provider.apiKeyEnv
  if (ref !== undefined && (typeof ref !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(ref))) {
    throw new Error('Use a DSH credential reference for the local provider.')
  }
  const models = provider.models.map(model => Object.fromEntries(modelFields.filter(field => Object.hasOwn(model, field))
    .map(field => [field, model[field]])))
  return [
    { id: pi, disabled: false, config: { providers: { [selected.provider]: {
      api: provider.api, baseURL: provider.baseURL, models,
      ...(typeof provider.displayName === 'string' ? { displayName: provider.displayName } : {}),
      ...(ref ? { apiKeyEnv: ref } : {}),
    } } } },
    { id: defaultModel, disabled: false, config: { provider: selected.provider, model: selected.model } },
  ]
}

export function assertHostProfile(rows, port, dataDir) {
  const bind = rows.filter(row => row.id === 'webserver')
  const apps = rows.filter(row => row.id === app)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || bind.length !== 1 ||
      bind[0].config?.host !== '127.0.0.1' || bind[0].config?.port !== port ||
      apps.length !== 1 || apps[0].config?.stateDir !== join(dataDir, 'state') ||
      apps[0].config?.memoryDir !== join(dataDir, 'memory')) {
    throw new Error('The profile must match the selected loopback port and dedicated state and memory directories.')
  }
}

export function configureModel({ patch, settings, enable, check = false, yaml, port, dataDir }) {
  const original = privateConfig(patch, file => readFileSync(file, 'utf8'))
  let rows
  let desired
  try {
    rows = yaml.load(original)
    if (enable) desired = yaml.load(readFileSync(settings, 'utf8'))
  } catch { throw new Error('Could not read the local DSH model configuration.') }
  if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string' && !Array.isArray(row?.insert))) {
    throw new Error('Invalid dedicated profile patch.')
  }
  assertHostProfile(rows, port, dataDir)
  const matches = rows.filter(row => row.id === app)
  if (matches.length !== 1 || matches[0].config?.dingtalkEnabled !== true) throw new Error('Configure the dedicated DingTalk app first.')
  matches[0].config.dingtalkModelJobs = true
  // Keep official DeepSeek login/models and normal LLM routing enabled; only gate third-party pi-ai providers on opt-in.
  const modelRows = enable ? modelConfig(desired) : [{ id: pi, disabled: true }]
  const updated = rows.filter(row => !unlockedIds.has(row.id) &&
    !(row.insert?.length === 1 && row.insert[0]?.id === guardedLlmId))
  updated.push(...modelRows)
  const contents = yaml.dump(updated, { noRefs: true, lineWidth: -1 })
  if (check || contents === original) return
  const temporary = patch + '.' + randomUUID() + '.tmp'
  try {
    const file = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try { writeFileSync(file, contents); fsyncSync(file) } finally { closeSync(file) }
    privateConfig(temporary, () => {})
    renameSync(temporary, patch)
    privateConfig(patch, () => {})
  } finally {
    try { unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function installedDshVersion(runtimeDir) {
  const manifest = join(runtimeDir, 'runtime-host', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!existsSync(manifest)) return null
  try { return JSON.parse(readFileSync(manifest, 'utf8')).version ?? null } catch { return null }
}

export function upgradeRuntimeHost({ runtimeDir, version = PINNED_DSH_VERSION, npm = 'npm' }) {
  const previousVersion = installedDshVersion(runtimeDir)
  if (previousVersion === version) return { upgraded: false, previousVersion, version }
  const hostDir = join(runtimeDir, 'runtime-host')
  const cacheDir = join(runtimeDir, 'npm-cache')
  const staging = mkdtempSync(join(runtimeDir, 'runtime-host.staging-'))
  const backup = join(runtimeDir, `runtime-host.prev-${randomUUID()}`)
  let movedOld = false
  try {
    const install = spawnSync(npm, [
      'install', '--prefix', staging, '--cache', cacheDir,
      '--no-audit', '--no-fund', '--save-exact', `@deepseek-ai/dsh@${version}`,
    ], { stdio: 'inherit' })
    if (install.status !== 0) throw new Error(`Failed to install @deepseek-ai/dsh@${version}.`)
    const manifest = join(staging, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    const cli = join(staging, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (!existsSync(cli) || JSON.parse(readFileSync(manifest, 'utf8')).version !== version) {
      throw new Error(`Installed DSH host does not match ${version}.`)
    }
    if (existsSync(hostDir)) {
      renameSync(hostDir, backup)
      movedOld = true
    }
    renameSync(staging, hostDir)
    if (movedOld) rmSync(backup, { recursive: true, force: true })
    return { upgraded: true, previousVersion, version }
  } catch (error) {
    if (movedOld && !existsSync(hostDir) && existsSync(backup)) {
      try { renameSync(backup, hostDir) } catch { /* preserve backup for manual recovery */ }
    }
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  try {
    if (process.argv[2] === '--upgrade-host') {
      const runtimeDir = process.argv[3]
      const version = process.argv[4] || PINNED_DSH_VERSION
      if (!runtimeDir) throw new Error('Missing runtime directory.')
      const result = upgradeRuntimeHost({ runtimeDir, version })
      console.log(JSON.stringify(result))
    } else {
      const [manifest, patch, settings, mode, operation, port, dataDir] = process.argv.slice(2)
      configureModel({ patch, settings, enable: mode === 'enabled', check: operation === 'check',
        port: Number(port), dataDir, yaml: createRequire(manifest)('js-yaml') })
    }
  } catch {
    // Parser and filesystem exceptions can include source snippets. Keep all subprocess diagnostics static.
    console.error('Could not prepare the private DSH model configuration. Check the profile mode and local provider settings.')
    process.exitCode = 1
  }
}
