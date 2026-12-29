import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'im-pack-'))
const unpacked = join(scratch, 'package')
const run = (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const read = file => readFileSync(join(unpacked, file), 'utf8')
const required = file => {
  assert.ok(typeof file === 'string' && file && !file.startsWith('/') && !file.split('/').includes('..'), 'invalid package path')
  const matches = globSync(file, { cwd: unpacked })
  assert.ok(matches.length, `missing packed path: ${file}`)
  for (const match of matches) {
    const stat = statSync(join(unpacked, match))
    assert.ok(stat.isFile() && stat.size > 0, `empty or invalid packed file: ${match}`)
  }
}
function checkExports(value) {
  if (typeof value === 'string') required(value)
  else {
    assert.ok(value && Object.keys(value).length, 'missing export target')
    Object.values(value).forEach(checkExports)
  }
}
function checkImports(file, manifest) {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)
  const check = spec => {
    if (isBuiltin(spec)) return
    if (spec.startsWith('.')) return required(join(dirname(file), spec))
    const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')
    // The DSH browser module loader supplies React. Server imports need a runtime declaration.
    if (file === 'lib/client.js' && ['react', 'react-dom'].includes(name)) return
    assert.ok(manifest.dependencies?.[name] || manifest.peerDependencies?.[name], `${file}: undeclared runtime dependency ${name}`)
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) check(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === 'require')
      && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) check(node.arguments[0].text)
    ts.forEachChild(node, visit)
  }
  visit(tree)
}

try {
  run('pnpm', ['pack', '--pack-destination', scratch])
  const archives = readdirSync(scratch).filter(file => file.endsWith('.tgz'))
  assert.equal(archives.length, 1, 'expected a single pnpm archive')
  const archive = join(scratch, archives[0])
  const paths = run('tar', ['-tzf', archive]).trim().split('\n')
  for (const path of paths) {
    assert.ok(path.startsWith('package/') && !path.split('/').includes('..'), `invalid archive path: ${path}`)
    assert.match(path, /^package\/(?:LICENSE|README\.md|package\.json|cordis\.patch\.yml|lib\/[\w-]+\.(?:js|d\.ts)|locale\/[\w-]+\.json|prompts\/(?:team\/)?[\w-]+\.md|skills\/[\w-]+\/SKILL\.md)$/)
    assert.doesNotMatch(path, /\/(?:tests?|fixtures?|__tests__|coverage|node_modules|tmp|\.[^/]+)(?:\/|$)|\.(?:test|spec)\.|\.(?:log|tgz|tmp|sqlite.*|bak|swp)$/i)
  }
  run('tar', ['-xzf', archive, '-C', scratch])
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, 'dsh-im-superagent')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.publishConfig.access, 'public')
  assert.equal(manifest.license, 'MIT')
  assert.match(read('LICENSE'), /DeepSeek Harness Team/)
  assert.equal(manifest.dsh.manifestVersion, 1)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.4')
  assert.match(read('lib/client.js'), /__ModuleLoader__\.load\(\{\s*id: ["']dsh-im-superagent["']/)
  for (const file of ['LICENSE', 'README.md', manifest.main, manifest.types, manifest.dsh.bundle.patch, 'cordis.patch.yml', 'lib/client.js']) required(file)
  for (const key of ['.', './client', './github-watch', './feishu-watch', './memory-schedule', './package.json', './locale/*.json']) assert.ok(manifest.exports[key], `missing export ${key}`)
  checkExports(manifest.exports)
  for (const pattern of ['lib/**/*.d.ts', 'locale/*.json', 'prompts/**/*.md', 'skills/**/SKILL.md']) {
    const assets = globSync(pattern, { cwd: root })
    assert.ok(assets.length, `no source assets: ${pattern}`)
    assets.forEach(required)
  }
  for (const dep of ['proper-lockfile', 'yaml', 'zod']) assert.ok(manifest.dependencies?.[dep], `missing dependency: ${dep}`)
  const modules = globSync('lib/**/*.js', { cwd: unpacked })
  assert.ok(modules.length)
  for (const file of modules) checkImports(file, manifest)
  console.log(`PASS pnpm pack: ${paths.length} entries, ${modules.length} JS modules, exports, patch, assets and runtime dependencies`)
} catch (error) {
  console.error('FAIL smoke-pack', error.message)
  process.exitCode = 1
} finally { rmSync(scratch, { recursive: true, force: true }) }
