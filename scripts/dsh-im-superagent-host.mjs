import { chmodSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { assertHostProfile, guardedLlm, guardedLlmId } from './dsh-im-superagent-model.mjs'
import { hasProbeGate, probeModel } from './dsh-im-superagent-probe-llm.mjs'

// Boot the installed DSH Web profile without importing any .env credentials.
const runtime = dirname(process.env.DSH_HOME)
const require = createRequire(join(runtime, 'runtime-host', 'package.json'))
const [profile, ...args] = process.argv.slice(2)
const hostManifest = require.resolve('@deepseek-ai/dsh/package.json')
if (require(hostManifest).version !== '0.2.1-alpha.2') throw new Error('Install DSH 0.2.1-alpha.2 for this profile.')
const hostRequire = createRequire(hostManifest)
const { load } = hostRequire('js-yaml')
const config = join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml')
const patch = load(readFileSync(config, 'utf8'))
const web = patch.filter(row => row.id === 'web-runtime')
const llm = patch.filter(row => row.id === 'llm')
const guards = patch.filter(row => row.id === undefined).flatMap(row => row.insert ?? []).filter(row => row.id === guardedLlmId)
const app = patch.filter(row => row.id === 'dsh-superagent')
const modelEnabled = patch.some(row => row.id === 'llm-pi-ai' && row.disabled === false)
const address = '127.0.0.1'
const port = Number(args[4])
if (args.length !== 5 || args.slice(0, 4).join(' ') !== `--no-open --host ${address} --port`) {
  throw new Error('Use the dedicated worktree launcher.')
}
assertHostProfile(patch, port, dirname(runtime))
if (web.length !== 1 || web[0].config?.printUrl !== false || web[0].config?.openBrowser !== false) {
  throw new Error('Disable DSH browser URL logging and native handoff in the dedicated profile.')
}
if ((modelEnabled && (llm.length !== 1 || llm[0].disabled !== true ||
    guards.length !== 1 || guards[0].name !== guardedLlm || guards[0].disabled)) ||
    app.length !== 1 || app[0].config?.dingtalkEnabled !== true || app[0].config?.dingtalkModelJobs !== false ||
    ['llm-deepseek', 'llm-deepseek-account', 'dsh-superagent-github', 'dsh-superagent-feishu'].some(id =>
      patch.filter(row => row.id === id).length !== 1 || patch.find(row => row.id === id).disabled !== true)) {
  throw new Error('The dedicated profile requires the probe-only LLM and archive-only DingTalk configuration.')
}
const { runProfile } = await import(require.resolve('@deepseek-ai/dsh/profile-boot'))
const { createLaunchEnvironmentSnapshot } = await import(hostRequire.resolve('@deepseek-ai/dsh-launch-environment'))
const { ctx } = await runProfile({
  profile,
  patchFiles: [],
  args,
  environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
})
if (modelEnabled) {
  if (!hasProbeGate(ctx.get('llm'))) throw new Error('The dedicated model guard did not mount.')
  const probePath = join(runtime, `probe-${process.pid}.sock`)
  let probing = false
  const probeServer = createServer(async client => {
    client.on('error', () => client.destroy())
    if (probing) { client.end('busy\n'); return }
    probing = true
    try {
      const catalog = await ctx.sessionController.modelCatalog()
      const result = await probeModel(ctx.llm, catalog.default)
      client.end(result + '\n')
    } catch {
      client.end('model_error\n')
    } finally { probing = false }
  })
  probeServer.listen(probePath, () => chmodSync(probePath, 0o600))
  probeServer.unref()
}

// Use DSH's real login exchange. The authenticated URL moves through a private
// Unix socket and is never printed or passed as an argument to another process.
const base = `http://${address}:${port}/`
const socketPath = join(runtime, `browser-${process.pid}.sock`)
const server = createServer(client => {
  client.on('error', () => client.destroy())
  client.end(ctx.connection.authenticatedUrl(base) + '\n')
})
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600)
  console.log(`DSH ${profile} (PID ${process.pid}) ready at ${base}`)
})
server.unref()
