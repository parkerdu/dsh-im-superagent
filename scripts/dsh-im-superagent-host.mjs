import { chmodSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { PINNED_DSH_VERSION, assertHostProfile } from './dsh-im-superagent-model.mjs'
import { probeModel } from './dsh-im-superagent-probe-llm.mjs'

// Boot the installed DSH Web profile without importing any .env credentials.
const runtime = dirname(process.env.DSH_HOME)
const require = createRequire(join(runtime, 'runtime-host', 'package.json'))
const [profile, ...args] = process.argv.slice(2)
const hostManifest = require.resolve('@deepseek-ai/dsh/package.json')
if (require(hostManifest).version !== PINNED_DSH_VERSION) throw new Error(`Install DSH ${PINNED_DSH_VERSION} for this profile.`)
const hostRequire = createRequire(hostManifest)
const { load } = hostRequire('js-yaml')
const config = join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml')
const patch = load(readFileSync(config, 'utf8'))
const web = patch.filter(row => row.id === 'web-runtime')
const app = patch.filter(row => row.id === 'dsh-superagent')
const address = '127.0.0.1'
const port = Number(args[4])
if (args.length !== 5 || args.slice(0, 4).join(' ') !== `--no-open --host ${address} --port`) {
  throw new Error('Use the dedicated worktree launcher.')
}
assertHostProfile(patch, port, dirname(runtime))
if (web.length !== 1 || web[0].config?.printUrl !== false || web[0].config?.openBrowser !== false) {
  throw new Error('Disable DSH browser URL logging and native handoff in the dedicated profile.')
}
if (app.length !== 1 || app[0].config?.dingtalkEnabled !== true || app[0].config?.dingtalkModelJobs !== true ||
    ['llm', 'llm-deepseek', 'llm-deepseek-account'].some(id => patch.some(row => row.id === id && row.disabled === true)) ||
    ['dsh-superagent-github', 'dsh-superagent-feishu'].some(id =>
      patch.filter(row => row.id === id).length !== 1 || patch.find(row => row.id === id).disabled !== true)) {
  throw new Error('The dedicated profile requires enabled DingTalk model jobs, DeepSeek account/API models, and disabled GitHub/Feishu sources.')
}
const { runProfile } = await import(require.resolve('@deepseek-ai/dsh/profile-boot'))
const { createLaunchEnvironmentSnapshot } = await import(hostRequire.resolve('@deepseek-ai/dsh-launch-environment'))
const { ctx } = await runProfile({
  profile,
  patchFiles: [],
  args,
  environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
})

function authenticatedEntryUrl(base) {
  if (typeof ctx.connection?.authenticatedUrl === 'function') return ctx.connection.authenticatedUrl(base)
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries)
  const entry = entries.find(item => item?.open && typeof item.url === 'string') ?? entries.find(item => typeof item?.url === 'string')
  if (!entry) throw new Error('DSH did not provide an authenticated browser entry URL.')
  return entry.url
}

const probePath = join(runtime, `probe-${process.pid}.sock`)
let probing = false
const probeServer = createServer(async client => {
  client.on('error', () => client.destroy())
  if (probing) { client.end('busy\n'); return }
  probing = true
  try {
    const catalog = await ctx.modelController.catalog()
    const result = await probeModel(ctx.llm, catalog.default)
    client.end(result + '\n')
  } catch {
    client.end('model_error\n')
  } finally { probing = false }
})
probeServer.listen(probePath, () => chmodSync(probePath, 0o600))
probeServer.unref()

// Use DSH's real login exchange. The authenticated URL moves through a private
// Unix socket and is never printed or passed as an argument to another process.
const base = `http://${address}:${port}/`
const socketPath = join(runtime, `browser-${process.pid}.sock`)
const server = createServer(client => {
  client.on('error', () => client.destroy())
  try { client.end(authenticatedEntryUrl(base) + '\n') }
  catch { client.destroy() }
})
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600)
  console.log(`DSH ${profile} (PID ${process.pid}) ready at ${base}`)
})
server.unref()
