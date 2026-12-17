import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'

const { values } = parseArgs({ options: { root: { type: 'string' } } })
const root = resolve(values.root ?? join(import.meta.dirname, '..'))
const read = file => readFileSync(join(root, file), 'utf8')
const present = file => existsSync(join(root, file))
let errors = 0, production = 0, tests = 0
function fail(file, message) {
  errors++
  console.error(`FAIL ${file} — ${message}`)
}
function* walk(folder) {
  if (!present(folder)) return
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const file = join(folder, entry.name)
    if (entry.isDirectory()) yield* walk(file)
    else if (entry.isFile()) yield file
    else fail(file, 'unexpected link or special file')
  }
}

const debtPath = 'docs/exec-plans/debt.md'
function limits(markdown) {
  const rows = new Map()
  for (const [, file, count] of markdown.matchAll(/^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|/gm)) {
    if (rows.has(file) || Number(count) <= 450) fail(debtPath, `invalid watermark for ${file}`)
    rows.set(file, Number(count))
  }
  return rows
}
const debt = limits(present(debtPath) ? read(debtPath) : '')
if (present('.git')) {
  const previous = spawnSync('git', ['show', `HEAD:${debtPath}`], { cwd: root, encoding: 'utf8' })
  if (previous.status === 0) {
    const baseline = limits(previous.stdout)
    for (const [file, limit] of debt) {
      if (limit > (baseline.get(file) ?? 450)) fail(debtPath, `new or raised exemption for ${file}`)
    }
  }
}
const artifacts = /\.(?:tgz|log|sqlite(?:-wal|-shm|-journal)?)$/i
for (const file of readdirSync(root)) {
  if (file === 'repos.json' || file === 'local') fail(file, 'multi-repository residue')
  if (artifacts.test(file)) fail(file, 'root artifact')
}

const credentials = [
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}/,
  /\b(?:access_token|api_key|auth_token)=[\w.+/=-]{16,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/i,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bBearer\s+[\w./+=-]{20,}/i,
  /\b(?:api[_-]?key|secret|password|access[_-]?token|token|dingtalkApprovalDigest)["']?\s*[:=]\s*["'`][\w+/=.\-]{24,}["'`]/i,
  /https?:\/\/(?!user:pass@)[^\s/:@"']+:[^\s/@"']+@|https?:\/\/[\w.-]+\.(?:corp|internal)\b/i,
]
// The existing browser uses only these named exports from shared modules.
const shared = new Map(Object.entries({
  'src/limits': ['LIMITS'], 'src/setup': ['SETUP_PROBLEMS'], 'src/sources/host': ['HEALTH_TEXT'],
  'src/app/api': ['THREAD_FILTERS', 'TICKET_FILTERS'], 'src/admission': ['ADMISSION_DEFAULTS', 'ADMISSION_OPTIONS'],
  'src/core/errors': ['USER_ERRORS'], 'src/core/reasons': ['reasonText'],
  'src/navigation': ['openKnownSession', 'SessionNavigationError'],
}))
function boundary(file, spec, typeOnly, names) {
  const raw = spec.split(/[?#]/)[0]
  const target = (raw.startsWith('.') || raw.startsWith('/') ? relative(root, resolve(root, dirname(file), raw))
    : raw.replace(/^@\//, 'src/')).replace(/\.[cm]?[jt]sx?$/, '')
  if (file.startsWith('src/brain/') && /^src\/(im-core|channels|dingtalk|client)(\/|$)/.test(target))
    return 'brain must not import IM or UI'
  if (/^src\/(im-core|channels)\//.test(file) &&
    /^(?:src\/(?:(?:brain\/)?executor(?:\/|$)|app\/sessions|brain\/memory\/ledger)|@deepseek-ai\/dsh-agent(?:\/|$))/.test(target))
    return 'IM must use the brain ports'
  if (!file.startsWith('src/client/') || typeOnly || target.startsWith('src/client/')) return
  if (/^(react|react-dom)(\/|$)/.test(target)) return
  if (names?.length && names.every(name => shared.get(target)?.includes(name))) return
  return 'client runtime import outside browser allowlist'
}
function inspect(file, source, isTest) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  function report(node, reason) {
    fail(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, reason)
  }
  function check(node, literal, typeOnly = false, bindings) {
    if (!literal || !ts.isStringLiteralLike(literal)) return
    const names = bindings?.elements?.filter(item => !item.isTypeOnly).map(item => (item.propertyName ?? item.name).text)
    const reason = boundary(file, literal.text, typeOnly, names)
    if (reason) report(node, reason)
  }
  function visit(node) {
    if (isTest) {
      if (ts.isCallExpression(node)) {
        const fn = node.expression.getText(tree)
        const body = node.arguments.find(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))?.body
        if (/^(it|test)(?:\.|$)/.test(fn) && body && ts.isBlock(body) && body.statements.every(item => ts.isEmptyStatement(item)))
          report(node, 'empty test body')
        if (/^expect\(\s*(true|false|null|undefined|\d+)\s*\)\.(?:toBe|toEqual|toStrictEqual)$/.test(fn) &&
            node.arguments[0]?.getText(tree) === fn.match(/\(\s*(\w+)/)[1]) report(node, 'constant assertion')
        if (/^expect\(\s*(true|false)\s*\)\.(toBeTruthy|toBeFalsy)$/.test(fn)) report(node, 'constant assertion')
      }
    } else if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      check(node, node.moduleSpecifier, clause?.isTypeOnly, !clause?.name && clause?.namedBindings)
    } else if (ts.isExportDeclaration(node)) check(node, node.moduleSpecifier, node.isTypeOnly, node.exportClause)
    else if (ts.isImportEqualsDeclaration(node)) check(node, node.moduleReference.expression, node.isTypeOnly)
    else if (ts.isImportTypeNode(node)) check(node, node.argument.literal, true)
    else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(tree) === 'require')
        check(node, node.arguments[0])
      if (/^src\/(brain|im-core|channels)\//.test(file) && !/^src\/im-core\/(review-service|auto-release)\.ts$/.test(file)
          && node.expression.name?.text === 'send') report(node, 'send outside review-service or auto-release')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (file === 'src/brain/memory/steward.ts' &&
    /notes(?:[\\/]+|['"`]\s*,\s*['"`])rules\b/.test(source) &&
    /\b(?:write\w*|append\w*|rename\w*|unlink\w*|rm(?:Sync)?|mkdir\w*|copyFile\w*|createWriteStream|open(?:Sync)?)\s*\(/i.test(source))
    fail(file, 'Steward must not write notes/rules')
}

for (const folder of ['src', 'scripts', 'tests', 'docs']) {
  for (const file of walk(folder)) {
    if (folder === 'src' && artifacts.test(file)) { fail(file, 'source artifact'); continue }
    const source = read(file)
    for (const pattern of credentials) {
      const match = pattern.exec(source)
      if (match) fail(`${file}:${source.slice(0, match.index).split('\n').length}`, 'possible credential or private endpoint (redacted)')
    }
    const lines = source ? source.split('\n').length - Number(source.endsWith('\n')) : 0
    const typed = /\.tsx?$/.test(file)
    if (folder === 'src' && typed) production += lines
    if (folder === 'tests' && typed) tests += lines
    if ((folder === 'src' && (typed || file.endsWith('.css'))) || /^scripts\/[^/]+\.mjs$/.test(file) || debt.has(file)) {
      const limit = debt.get(file) ?? 450
      if (lines > limit) fail(file, `${lines} lines exceed watermark ${limit}`)
      if (lines < limit && debt.has(file)) console.warn(`WARN ${file} — lower or remove watermark ${limit} (now ${lines})`)
      debt.delete(file)
    }
    if (typed && folder === 'src') inspect(file, source, false)
    if (folder === 'tests' && /\.[cm]?[jt]sx?$/.test(file)) inspect(file, source, true)
  }
}
for (const file of debt.keys()) fail(debtPath, `remove unused watermark for ${file}`)
console.log(`TS/TSX tests/production: ${tests}/${production} = ${production ? (tests / production).toFixed(3) : 'n/a'}`)
console.log(errors ? `FAIL guard (${errors} violations)` : 'PASS guard')
process.exitCode = errors ? 1 : 0
