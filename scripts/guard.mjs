import { isUtf8 } from 'node:buffer'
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
    if (['node_modules', '.git'].includes(entry.name)) continue
    if (entry.isDirectory()) {
      if (folder) yield* walk(file) // At the root only read files. Scan listed trees separately.
    } else if (entry.isFile()) yield file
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
  if (file.startsWith('src/brain/') && (/^src\/(im-core|channels|dingtalk|client)(\/|$)/.test(target) || /^@deepseek-ai\/dsh-/.test(target)))
    return 'brain must not import IM or UI'
  const channel = file.match(/^src\/channels\/(?:[^/]+\/)?/)?.[0]
  if (channel || file.startsWith('src/im-core/')) {
    const host = /^@deepseek-ai\/dsh-(agent|session|llm|tools|executor)(?:[-/]|$)/.test(target)
    const internal = /^src\/(?:executor(?:\/|$)|dingtalk\/memory|app\/(?:sessions|store|draft-session-runner)|brain\/(?:executor|worker|memory\/ledger))/.test(target)
    const brain = /^src\/brain(?:\/|$)/.test(target)
    const port = /\/(?:[\w-]+-)?ports?(?:\/|$)/.test(target)
    const outsideChannel = channel && target.startsWith('src/') && !target.startsWith(channel) && !/^src\/im-core(?:\/|$)/.test(target)
    if (host || internal || (brain && !port) || outsideChannel) return 'IM must use the brain ports'
  }
  if (!file.startsWith('src/client/') || typeOnly || target.startsWith('src/client/')) return
  if (/^(react|react-dom)(\/|$)/.test(target)) return
  if (names?.length && names.every(name => shared.get(target)?.includes(name))) return
  return 'client runtime import outside browser allowlist'
}
function property(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
}
function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))) node = node.expression
  return node
}
function literal(node) {
  node = unwrap(node)
  return node && (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)
    || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)
    || (ts.isIdentifier(node) && node.text === 'undefined') || (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)))
}
function empty(body) {
  const noValue = value => !value || literal(value) || (ts.isVoidExpression(value) && literal(value.expression))
  if (!ts.isBlock(body)) return noValue(unwrap(body))
  return body.statements.every(item => ts.isEmptyStatement(item) || (ts.isReturnStatement(item) && noValue(item.expression)))
}
function constantAssertion(node) {
  const matcher = property(node.expression)
  if (!matcher) return false
  let subject = unwrap(node.expression.expression)
  if (property(subject) === 'not') subject = unwrap(subject.expression)
  if (!ts.isCallExpression(subject) || subject.expression.text !== 'expect' || !literal(subject.arguments[0])) return false
  return ['toBeTruthy', 'toBeFalsy'].includes(matcher)
    || (['toBe', 'toEqual', 'toStrictEqual'].includes(matcher) && literal(node.arguments[0]))
}
function sendBinding(node) {
  if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent)) return false
  const name = node.propertyName ?? node.name
  return ts.isComputedPropertyName(name) ? ts.isStringLiteralLike(name.expression) && name.expression.text === 'send' : name.text === 'send'
}
function inspect(file, source, isTest) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const restrictedSend = /^src\/(brain|im-core|channels)\//.test(file) && !/^src\/im-core\/(review-service|auto-release)\.ts$/.test(file)
  const contract = file.startsWith('tests/contracts/')
  function report(node, reason) {
    fail(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, reason)
  }
  function check(node, literal, typeOnly = false, bindings) {
    if (!literal || !ts.isStringLiteralLike(literal)) return
    const names = bindings?.elements?.filter(item => !item.isTypeOnly).map(item => (item.propertyName ?? item.name).text)
    const pureTypes = bindings?.elements?.length > 0 && bindings.elements.every(item => item.isTypeOnly)
    const reason = boundary(file, literal.text, typeOnly || pureTypes, names)
    if (reason) report(node, reason)
  }
  function visit(node) {
    if (isTest) {
      if (contract && ['skip', 'only'].includes(property(node))) report(node, 'skip/only forbidden in contracts')
      if (ts.isCallExpression(node)) {
        const body = node.arguments.find(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))?.body
        if (body && /^(it|test)(?:\.|$)/.test(node.expression.getText(tree)) && empty(body)) report(node, 'empty test body')
        if (constantAssertion(node)) report(node, 'constant assertion')
      }
    } else if (restrictedSend && (property(node) === 'send' || sendBinding(node))) {
      report(node, 'send outside review-service or auto-release')
    } else if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      check(node, node.moduleSpecifier, clause?.isTypeOnly, !clause?.name && clause?.namedBindings)
    } else if (ts.isExportDeclaration(node)) check(node, node.moduleSpecifier, node.isTypeOnly, node.exportClause)
    else if (ts.isImportEqualsDeclaration(node)) check(node, node.moduleReference.expression, node.isTypeOnly)
    else if (ts.isImportTypeNode(node)) check(node, node.argument.literal, true)
    else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(tree) === 'require')
        check(node, node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (/^src\/brain\/memory\/steward\.[cm]?[jt]sx?$/.test(file) &&
    /notes(?:[\\/]+|['"`]\s*,\s*['"`])rules\b/.test(source) &&
    /\b(?:write\w*|append\w*|rename\w*|unlink\w*|rm(?:Sync)?|mkdir\w*|copyFile\w*|createWriteStream|open(?:Sync)?)\s*\(/i.test(source))
    fail(file, 'Steward must not write notes/rules')
  if (/^src\/brain\/memory\/steward\.[cm]?[jt]sx?$/.test(file) &&
    /(?:SOUL\.md|soul-store|SoulStore)/i.test(source))
    fail(file, 'Steward must not access SOUL.md')
}

const code = /\.[cm]?[jt]sx?$/
for (const folder of ['', 'src', 'scripts', 'tests', 'docs', 'prompts', 'skills', 'locale']) {
  for (const file of walk(folder)) {
    if (artifacts.test(file)) {
      if (!/^tests\/(?:\.?(?:tmp|temp)|__tmp__)\//.test(file)) fail(file, 'unexpected artifact')
      continue
    }
    const bytes = readFileSync(join(root, file))
    const program = code.test(file) && (folder === 'src' || folder === 'tests')
    if (!program && (!isUtf8(bytes) || bytes.includes(0))) continue
    const source = bytes.toString('utf8')
    for (const pattern of credentials) {
      const match = pattern.exec(source)
      if (match) fail(`${file}:${source.slice(0, match.index).split('\n').length}`, 'possible credential or private endpoint (redacted)')
    }
    const lines = source ? source.split('\n').length - Number(source.endsWith('\n')) : 0
    const typed = /\.tsx?$/.test(file)
    if (folder === 'src' && typed) production += lines
    if (folder === 'tests' && typed) tests += lines
    if ((folder === 'src' && (code.test(file) || file.endsWith('.css'))) || folder === 'scripts' || debt.has(file)) {
      const limit = debt.get(file) ?? 450
      if (lines > limit) fail(file, `${lines} lines exceed watermark ${limit}`)
      if (lines < limit && debt.has(file)) console.warn(`WARN ${file} — lower or remove watermark ${limit} (now ${lines})`)
      debt.delete(file)
    }
    if (program) inspect(file, source, folder === 'tests')
  }
}
for (const file of debt.keys()) fail(debtPath, `remove unused watermark for ${file}`)
console.log(`TS/TSX tests/production: ${tests}/${production} = ${production ? (tests / production).toFixed(3) : 'n/a'}`)
console.log(errors ? `FAIL guard (${errors} violations)` : 'PASS guard')
process.exitCode = errors ? 1 : 0
