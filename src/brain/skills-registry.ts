import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'
import { escapeXml, redactPaths } from './memory/prompt-composer.ts'

export interface SkillRefStore {
  references<T>(channel: string): T[]
  reference(channel: string, id: string, metadata?: object): void
}

export interface SkillRef {
  id: string; name: string; description: string; sourcePath: string
  enabled: boolean; status: 'ready' | 'missing'; updatedAt: number
}
/** Safe error code for a rejected reference or an unavailable picker. */
export class SkillError extends Error {}
const metadata = z.object({ name: z.string().trim().min(1).max(128), description: z.string().trim().min(1).max(2048) })
function inspect(path: string, load = false) {
  try {
    const absolute = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
    if (!isAbsolute(absolute) || /[\r\n\0]/.test(path)) throw new SkillError()
    const file = basename(absolute) === 'SKILL.md' ? absolute : join(absolute, 'SKILL.md')
    const sourcePath = realpathSync(file)
    if (basename(sourcePath) !== 'SKILL.md') throw new SkillError()
    const fd = openSync(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size > 256 * 1024) throw new SkillError()
      const header = Buffer.alloc(Math.min(stat.size, 16384))
      const bytes = readSync(fd, header, 0, header.length, 0)
      const yaml = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(header.toString('utf8', 0, bytes))?.[1]
      if (!yaml) throw new SkillError()
      const data = metadata.parse(parse(yaml, { maxAliasCount: 0, schema: 'failsafe', logLevel: 'error' }))
      return { ...data, sourcePath, body: load ? redactPaths(readFileSync(fd, 'utf8')) : undefined }
    } finally { closeSync(fd) }
  } catch { throw new SkillError('invalid_skill') }
}

/** Resolves skill IDs to validated local files without storing their bodies. */
export class SkillsRegistry {
  constructor(private readonly ledger: () => SkillRefStore, private readonly channel: string) {}
  list() {
    return this.ledger().references<SkillRef>(this.channel).map(item => {
      let status: SkillRef['status'] = 'ready'
      let { name, description } = item
      try {
        const data = inspect(item.sourcePath)
        if (data.sourcePath !== item.sourcePath) throw new SkillError()
        name = data.name
        description = data.description
      } catch { status = 'missing' }
      return { ...item, name, description, status }
    })
  }
  pick(path: string) {
    const { name, description, sourcePath } = inspect(path)
    return { name, description, sourcePath }
  }
  save(input: { sourcePath?: string; enabled?: boolean }, id?: string) {
    const items = this.list()
    const previous = items.find(item => item.id === id)
    if (id && !previous) throw new SkillError('missing_skill')
    const data = input.sourcePath !== undefined ? this.pick(input.sourcePath) : previous
    if (!data || items.some(item => item.sourcePath === data.sourcePath && item.id !== id)) throw new SkillError('invalid_skill')
    const ref: SkillRef = { ...data, id: id ?? randomUUID(), status: input.sourcePath ? 'ready' : previous!.status,
      enabled: input.enabled ?? previous?.enabled ?? true, updatedAt: Date.now() }
    if (ref.enabled && ref.status === 'missing') throw new SkillError('missing_skill')
    this.ledger().reference(this.channel, ref.id, ref)
    return ref
  }
  remove(id: string) {
    if (!this.list().some(item => item.id === id)) throw new SkillError('missing_skill')
    this.ledger().reference(this.channel, id)
    return { removed: true }
  }
  readSkill(id: string) {
    const item = this.list().find(ref => ref.id === id && ref.enabled && ref.status === 'ready')
    if (!item) throw new SkillError('unavailable_skill')
    const loaded = inspect(item.sourcePath, true)
    if (loaded.sourcePath !== item.sourcePath) throw new SkillError('unavailable_skill')
    return loaded.body!
  }
  enabled() {
    return this.list().filter(item => item.enabled && item.status === 'ready').map(({ id, name, description }) => ({
      id, name: 'im-' + id, description: redactPaths(name + ' — ' + description), load: () => this.readSkill(id),
    }))
  }
  preview(items = this.list()) {
    const ready = items.filter(item => item.enabled && item.status === 'ready')
    const xml = ['<available-skills>', '使用原生 skill 工具，名称为 im- 加技能 ID。',
      ...ready.map(({ id, name, description }) =>
        '<skill id="' + id + '" name="' + escapeXml(name) + '"><description>' + escapeXml(description) + '</description></skill>'),
      '</available-skills>'].join('\n')
    return { xml, total: ready.length, approxTokens: Math.ceil(xml.length / 2.6) }
  }
}
