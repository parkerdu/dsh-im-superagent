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

function run(file?: string, value?: string) {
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
    if (file) put(file, value!)
    return spawnSync(process.execPath, [guard, '--root', root], { encoding: 'utf8', cwd: root })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

it('permits type-only, shared values, comments and exact historical debt', () => {
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('PASS guard')
})
it.each(cases)('rejects %s with the offending path and reason', (file, value, reason) => {
  const result = run(file, value)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(file)
  expect(result.stderr).toContain(reason)
  expect(result.stdout + result.stderr).not.toContain(fake)
})
