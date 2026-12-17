import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const guard = fileURLToPath(new URL('../../scripts/guard.mjs', import.meta.url))
const fake = 'sk-' + 'synthetic'.repeat(4)
const cases = [
  ['src/brain/nested/fail.ts', "import type { Adapter } from '../../channels/dingtalk.js'", 'brain'],
  ['src/client/mixed.ts', "import { type Store, load } from '../app/store'", 'client runtime'],
  ['src/client/fail.tsx', "import { Store } from '../app/store.ts'", 'client runtime'],
  ['src/im-core/fail.ts', "export * from '../brain/memory/ledger.ts'", 'brain ports'],
  ['src/channels/test/fail.ts', "void import('@deepseek-ai/dsh-agent')", 'brain ports'],
  ['src/brain/memory/steward.ts', "writeFileSync(join(dir, 'notes', 'rules', 'x.md'), text)", 'notes/rules'],
  ['src/core/large.ts', Array(451).fill('// line').join('\n'), '450'],
  ['src/old.ts', '// extra\n'.repeat(452), '451'],
  ['repos.json', '{}', 'multi-repository'],
  ['leftover.tgz', 'archive', 'artifact'],
  ['src/nested/trace.sqlite', 'db', 'artifact'],
  ['docs/leak.md', fake, 'credential'],
  ['tests/empty.spec.ts', "it('empty', () => { /* no state */ })", 'empty test'],
  ['tests/constant.spec.ts', 'expect(true).toBe(true)', 'constant assertion'],
] as const

type Fixture = readonly [string, string]
function run(...files: Fixture[]) {
  const root = mkdtempSync(join(tmpdir(), 'im-guard-'))
  const put = (path: string, source: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), source)
  }
  try {
    put('src/client/view.ts', "import type { Store } from '../app/store.ts'\nimport { LIMITS } from '../limits.ts'")
    put('src/brain/good.ts', "// import 'src/client/bad.ts'\nexport const label = \"import '../channels/x'\"")
    put('src/old.ts', '// baseline\n'.repeat(451))
    put('docs/exec-plans/debt.md', '| `src/old.ts` | 451 | split |')
    for (const [file, value] of files) put(file, value)
    return spawnSync(process.execPath, [guard, '--root', root], { encoding: 'utf8', cwd: root })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

it('permits type-only, shared values, comments and exact historical debt', () => {
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('PASS guard')
})
it.each(cases)('rejects %s with the offending path and reason', (file, value, reason) => {
  const result = run([file, value])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(file)
  expect(result.stderr).toContain(reason)
  expect(result.stdout + result.stderr).not.toContain(fake)
})

it('allows inline types, channel interfaces, port contracts and isolated test artifacts', () => {
  const result = run(
    ['src/client/types.ts', "import { type Store } from '../app/store'"],
    ['src/client/types.mts', "import { type Store } from '../app/store'"],
    ['src/channels/ding/index.ts', "import './mapper.js'; import type { Adapter } from '../../im-core/adapter'"],
    ['src/im-core/review-service.ts', "import type { BrainPort } from '../brain/orchestrator-port'; adapter.send(input)"],
    ['tests/tmp/case/session.sqlite', 'scratch'], ['lib/generated.js', fake], ['node_modules/pkg/index.js', fake],
    ['image.bin', '\0' + fake], ['tests/contracts/good.spec.ts', "it('reads', () => expect(read()).toBe('ok'))"],
  )
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('PASS guard')
})

// Batch independent paths in one process, but require the expected diagnostic for every single path.
function rejectAll(files: readonly Fixture[], reason: string) {
  const result = run(...files)
  expect(result.status, result.stdout).toBe(1)
  const lines = result.stderr.split('\n')
  for (const [path] of files) {
    expect(lines.some(line => (line.startsWith('FAIL ' + path + ':') || line.startsWith('FAIL ' + path + ' —')) && line.includes(reason)), path).toBe(true)
  }
  expect(result.stdout + result.stderr).not.toContain(fake)
}

it('redacts secrets in root text and every shipped asset directory', () => {
  rejectAll(['README.md', 'AGENTS.md', '.env', 'cordis.patch.yml', 'package.json', 'prompts/team/x.md',
    'skills/plugin/SKILL.md', 'locale/zh.json'].map(path => [path, fake]), 'credential')
})
it('rejects every forbidden channel and IM core dependency across module formats', () => {
  const hosts = ['agent', 'session', 'llm', 'tools', 'executor'].map(name => '@deepseek-ai/dsh-' + name)
  const common = ['dingtalk/memory.ts', 'executor/dsh', 'app/sessions', 'app/store-read']
  const imports = (dir: string, paths: string[]): Fixture[] => {
    const modules = [...paths.map(path => (dir === 'im-core' ? '../' : '../../') + path), ...hosts]
    return modules.map((spec, i) => [`src/${dir}/case-${i}.mts`, `import '${spec}'`])
  }
  rejectAll([
    ...imports('channels/ding', [...common, 'app/runtime', 'brain/orchestrator-port']),
    ...imports('im-core', [...common, 'brain/executor/jobs', 'brain/worker-pool', 'brain/memory/ledger-store']),
    ['src/channels/ding/direct.ts', "import type { Runtime } from '../../app/runtime'"],
    ['src/im-core/jobs.ts', "void import('../brain/worker.ts')"],
    ['src/channels/ding/cli.cjs', "require('@deepseek-ai/dsh-session/types')"],
    ['src/im-core/store.mjs', "export * from '../app/store.js'"],
  ], 'brain ports')
})
it('enforces source and recursive script limits, including extensionless launchers', () => {
  const files = ['scripts/nested/check.sh', 'scripts/run', 'scripts/sub/task.ts', 'scripts/sub/file.js', 'scripts/a/b/sub.mjs',
    ...['ts', 'tsx', 'mts', 'cts', 'mjs', 'cjs', 'js'].map(ext => 'src/too-long.' + ext)]
  rejectAll(files.map(file => [file, '// line\n'.repeat(451)]), '450')
})
it('detects artifacts outside test scratch directories', () => {
  rejectAll(['tests/report.log', 'docs/a/sample.sqlite', 'scripts/sub/file.tgz'].map(path => [path, 'leftover']), 'artifact')
})
it('blocks bracket calls and destructured send aliases', () => {
  rejectAll([['src/brain/a.js', "x['send'](body)"], ['src/channels/ding/b.cts', 'x[`send`](body)'],
    ['src/im-core/c.mjs', 'const { send } = adapter'], ['src/brain/d.ts', 'const { send: deliver } = adapter']], 'send outside')
})
it('rejects expression no-ops, constant matchers and disabled or focused contracts', () => {
  rejectAll([['tests/noop.spec.ts', "it('noop', () => undefined)"]], 'empty test')
  rejectAll(["expect('a').toBe('a')", 'expect(true).not.toBe(false)', 'expect(1).toBeTruthy()', 'expect(true).toBeTruthy()']
    .map((expr, i) => [`tests/literal-${i}.spec.ts`, expr]), 'constant assertion')
  rejectAll(['it.skip', 'test.skip', 'describe.skip', 'it.only', 'test.only', 'describe.only']
    .map((fn, i) => [`tests/contracts/disabled-${i}.spec.ts`, `${fn}('check', () => expect(read()).toBe(1))`]), 'skip/only')
})
