import { chmodSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'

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
const bind = patch.filter(row => row.id === 'webserver')
const web = patch.filter(row => row.id === 'web-runtime')
const address = '127.0.0.1'
const port = 3082
if (bind.length !== 1 || bind[0].config?.host !== address || bind[0].config?.port !== port) {
  throw new Error('The dedicated profile must bind to 127.0.0.1:3082.')
}
if (web.length !== 1 || web[0].config?.printUrl !== false || web[0].config?.openBrowser !== false) {
  throw new Error('Disable DSH browser URL logging and native handoff in the dedicated profile.')
}
const { runProfile } = await import(require.resolve('@deepseek-ai/dsh/profile-boot'))
const { createLaunchEnvironmentSnapshot } = await import(hostRequire.resolve('@deepseek-ai/dsh-launch-environment'))
const { ctx } = await runProfile({
  profile,
  patchFiles: [],
  args,
  environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
})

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
