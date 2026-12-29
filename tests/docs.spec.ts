import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NUMBERED = /^(\d{3})-[a-z0-9-]+\.md$/
const numbered = readdirSync(join(ROOT, 'docs')).filter(name => NUMBERED.test(name)).sort()
const guides = ['README.md', 'docs/GETTING_STARTED.md']
const entries = [...guides, 'SETUP.md']
const documents = ['README.md', 'SETUP.md', ...readdirSync(join(ROOT, 'docs')).filter(name => name.endsWith('.md')).map(name => `docs/${name}`)]
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
function links(file: string): string[] {
  const targets = /(?:\]\(\s*|^\s*\[[^\]]+\]:\s*|\b(?:src|href|poster)=["'])([^\s)"']+)/gim
  return [...readFileSync(file, 'utf8').matchAll(targets)].map(match => match[1]!.split(/[?#]/)[0]!)
    .filter(target => target && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)).map(decodeURIComponent)
}
const files = (directory: string): string[] => readdirSync(join(ROOT, directory), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => relative(ROOT, join(entry.parentPath, entry.name)))
/**
 * Extract repo-relative file paths from the first column of a table under `## <heading>` in `docs/007-architecture.md`.
 * Bare filenames inherit the directory of the preceding path in the same cell.
 */
function listed(heading: string): string[] {
  const lines = read('docs/007-architecture.md').split('\n')
  const start = lines.indexOf(`## ${heading}`)
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  // The first two rows are the header and its separator.
  const rows = lines.slice(start, end < 0 ? undefined : end).filter(line => line.startsWith('| ')).slice(2)
  return rows.flatMap(row => {
    let directory = ''
    return [...row.split('|')[1]!.matchAll(/`([^`]+)`/g)].map(([, name]) => {
      if (!name!.includes('/')) return join(directory, name!)
      directory = dirname(name!)
      return name!
    })
  })
}

describe('documentation', () => {
  it.each(entries)('keeps internal operations and approval jargon out of %s', file => {
    expect(read(file)).not.toMatch(/Steward|sync-main|guard\.mjs|审核密钥|同源\s*30\s*秒|verify:live-core|pnpm\s+(?:guard|test:im)\b/i)
  })
  it.each(guides)('keeps the existing profile install and three-step first run actionable in %s', file => {
    const sections = read(file).split(/^### /m)
    const existing = sections.find(section => /^[^\n]*路径 A/.test(section))
    const fresh = sections.find(section => /^[^\n]*路径 B/.test(section))
    const install = /^[ \t]*dsh plugin --profile web add dsh-im-superagent[ \t]*$/m
    const add = /^[ \t]*dsh plugin --profile web add \.[ \t]*$/m
    expect(existing).toMatch(/已有.*Profile.*一条命令/i)
    expect(existing).toMatch(install)
    expect(existing).toMatch(add)
    expect(fresh).toMatch(/3\s*步/)
    const steps = fresh!.split(/^(?=\d+\. )/m).slice(1)
    expect(steps.map(step => step[0])).toEqual(['1', '2', '3'])
    expect(steps[0]).toMatch(/DeepSeek.*登录[\s\S]*npm install -g @deepseek-ai\/dsh@0\.3\.0-rc\.4\s+dsh web/)
    expect(steps[1]).toMatch(install)
    expect(steps[1]).toMatch(add)
    expect(steps[2]).toMatch(/dws auth login\s+dsh web/)
  })
  it('guides setup toward an existing profile or a new default web profile', () => {
    const setup = read('SETUP.md')
    expect(setup).toMatch(/路径 A.*直接装入现有 Profile/i)
    expect(setup).toMatch(/路径 B.*默认 `web` Profile/i)
    expect(setup).toMatch(/^dsh plugin --profile web add dsh-im-superagent$/m)
    expect(setup).toMatch(/^dsh plugin --profile <target-profile> add \.$/m)
  })
  it('numbers documents consecutively from 000', () => {
    expect(numbered.map(name => name.slice(0, 3))).toEqual(numbered.map((_, index) => String(index).padStart(3, '0')))
  })
  it('links numbered documents only to earlier numbered documents', () => {
    const violations = numbered.flatMap(name => links(join(ROOT, 'docs', name)).flatMap(target => {
      const linked = resolve(ROOT, 'docs', target)
      if (!linked.endsWith('.md')) return []
      const number = NUMBERED.exec(linked.slice(linked.lastIndexOf('/') + 1))?.[1]
      return dirname(linked) === join(ROOT, 'docs') && number !== undefined && number < name.slice(0, 3) ? [] : [`${name} → ${target}`]
    }))
    expect(violations).toEqual([])
  })
  it('resolves every local link', () => {
    const files = [...entries.map(name => join(ROOT, name)), ...numbered.map(name => join(ROOT, 'docs', name))]
    const missing = files.flatMap(file => links(file).filter(target => !existsSync(resolve(dirname(file), target))).map(target => `${file.slice(ROOT.length + 1)} → ${target}`))
    expect(missing).toEqual([])
  })
  it('leaves no merge conflict markers in any document', () => {
    expect(documents.filter(path => /^(<{7}|>{7}) /m.test(read(path)))).toEqual([])
  })
  it('lists every module of src in the module table of 007 Architecture, and only files that exist', () => {
    const modules = listed('Modules')
    expect(files('src').filter(path => !modules.includes(path))).toEqual([])
    expect(modules.filter(path => !existsSync(join(ROOT, path)))).toEqual([])
  })
  it('lists every test in the test table of 007 Architecture, and only files that exist', () => {
    const tests = listed('Tests')
    expect(files('tests').filter(path => /\.spec\.tsx?$/.test(path) && !tests.includes(path))).toEqual([])
    expect(tests.filter(path => !existsSync(join(ROOT, path)))).toEqual([])
  })
})
