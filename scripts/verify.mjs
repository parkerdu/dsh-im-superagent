import { spawnSync } from 'node:child_process'

const args = process.argv.slice(2)
if (args.some(arg => arg !== '--full')) throw new Error('Usage: node scripts/verify.mjs [--full]')
const steps = [['pnpm', 'typecheck'], ['node', 'scripts/guard.mjs'], ['pnpm', 'test:im'], ['pnpm', 'build']]
if (args.includes('--full')) steps.push(['pnpm', 'test:legacy'])

for (const [command, ...options] of steps) {
  const label = [command, ...options].join(' ')
  console.log(`\n> ${label}`)
  const start = performance.now()
  const result = spawnSync(command, options, { cwd: new URL('../', import.meta.url), stdio: 'inherit' })
  const seconds = ((performance.now() - start) / 1000).toFixed(2)
  if (result.status !== 0) {
    console.error(`FAIL ${label} (${seconds}s) ${result.error?.message ?? result.signal ?? result.status}`)
    process.exit(result.status ?? 1)
  }
  console.log(`PASS ${label} (${seconds}s)`)
}
