import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pi = 'llm-pi-ai'
const defaultModel = 'agent-default-model'
const app = 'dsh-superagent'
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
  matches[0].config.dingtalkModelJobs = false
  // The DSH default selector is a host dependency even when no provider can route.
  const modelRows = enable ? modelConfig(desired) : [{ id: pi, disabled: true }]
  const updated = rows.filter(row => row.id !== pi && row.id !== defaultModel && row.id !== 'llm' &&
    !(row.insert?.length === 1 && row.insert[0]?.id === guardedLlmId))
  // A patch row can disable a DSH entry. Its name is a match condition, so the
  // replacement service has to be inserted under its own entry ID.
  if (enable) updated.push({ id: 'llm', disabled: true }, { insert: [{ id: guardedLlmId, name: guardedLlm }] })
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

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  try {
    const [manifest, patch, settings, mode, operation, port, dataDir] = process.argv.slice(2)
    configureModel({ patch, settings, enable: mode === 'enabled', check: operation === 'check',
      port: Number(port), dataDir, yaml: createRequire(manifest)('js-yaml') })
  } catch {
    // Parser and filesystem exceptions can include source snippets. Keep all subprocess diagnostics static.
    console.error('Could not prepare the private DSH model configuration. Check the profile mode and local provider settings.')
    process.exitCode = 1
  }
}
