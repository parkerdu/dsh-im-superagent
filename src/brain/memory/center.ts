import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Memory, defaultMemoryRoot } from './ledger.ts'
import { abstract, classify, type CorrectionRequest } from './correction-router.ts'
import { MemoryConflict, saveRule, type RuleInput, type RuleCard } from './rules-store.ts'
import { inject } from './injector.ts'
import { organize } from './steward.ts'
import { noteName, scopeSchema, type NoteName } from './snapshots.ts'
import { SkillsRegistry } from '../skills-registry.ts'
import type { Generate, MemoryContext, MemoryInput } from '../memory-port.ts'

/** Lazily opens one ledger for legacy jobs and scoped owner workspaces. */
export class MemoryCenter {
  private opened?: Memory
  private account?: string
  bindAccount(account?: string) { this.account = account }
  private key(scope: string, account = this.account) {
    scopeSchema.parse(scope)
    if (scope === 'shared') return scope
    return 'scope:' + createHash('sha256').update(JSON.stringify([this.channel, account, scope])).digest('hex')
  }
  private running = 0
  private runs = 0
  readonly skills: SkillsRegistry
  constructor(private readonly path = defaultMemoryRoot(), private readonly generate: Generate, readonly channel: string) {
    this.skills = new SkillsRegistry(() => this.ledger, channel)
  }
  private get ledger() { return this.opened ??= new Memory(this.path, this.generate) }
  get root() { return this.ledger.root }
  exists() { return existsSync(join(this.path, '.ledger.sqlite')) }
  close() { this.opened?.close() }
  blockedCount(profile: string) { return this.opened?.blockedCount(profile) ?? 0 }
  recover(signal: AbortSignal) { return this.ledger.recover(signal) }
  version(id: string) { return this.ledger.version(id) }
  snapshot(scope: MemoryContext, budget: number) { return this.ledger.snapshot(scope, budget) }
  projections(scope: MemoryContext) { return this.ledger.projections(scope) }
  retryProjection(...args: Parameters<Memory['retryProjection']>) { return this.ledger.retryProjection(...args) }
  apply(id: string, input: MemoryInput, signal: AbortSignal) { return this.ledger.apply(id, input, signal) }

  state(scope: string, account = this.account) { return this.ledger.workspace(this.key(scope, account)) }
  async listRules(scope: string, account = this.account) { return this.state(scope, account).rules }
  async listSnapshots(scope: string) { return this.ledger.history(this.key(scope)).map(item => ({ ...item, scope })) }
  rollback(scope: string, id: string, baseRevision: number) {
    const key = this.key(scope)
    return this.ledger.change(key, baseRevision, 'owner', 'rollback', copy => {
      Object.assign(copy, this.ledger.workspace(key, id))
    })
  }
  async rule(scope: string, base: number | undefined, input: RuleInput, id?: string) {
    let rule!: RuleCard
    const { revision } = await this.ledger.change(this.key(scope), base, 'owner', 'rule', copy => {
      rule = saveRule(copy.rules, scope, input, id)
    })
    return { revision, rule }
  }
  deleteRule(scope: string, base: number, id: string) {
    return this.ledger.change(this.key(scope), base, 'owner', 'delete rule', copy => {
      const index = copy.rules.findIndex(rule => rule.id === id)
      if (index < 0) throw new MemoryConflict('missing_rule')
      copy.rules.splice(index, 1)
    })
  }
  note(scope: string, base: number, name: NoteName, content: string) {
    return this.ledger.change(this.key(scope), base, 'owner', name, copy => { copy.notes[noteName.parse(name)] = content })
  }
  steward() { return { running: this.running, runs: this.runs, blocked: this.opened?.blockedWorkspaces() ?? 0 } }
  async organize(scope: string, base: number) {
    this.running++
    try {
      const state = await this.ledger.change(this.key(scope), base, 'steward', 'organize notes', async copy => {
        copy.notes = await organize(copy.notes)
      })
      this.runs++
      return state
    } finally { this.running-- }
  }
  async submitCorrection(req: CorrectionRequest) {
    const route = classify(req.feedback)
    const { scope, baseRevision } = req
    if (route === 'case_only') return { route, revision: this.state(scope).revision }
    if (route === 'rule') {
      const { revision, rule } = await this.rule(scope, baseRevision, { category: req.category, text: abstract(req) })
      return { route, revision, ruleId: rule.id }
    }
    const { revision } = await this.ledger.change(this.key(scope), baseRevision, 'owner', 'knowledge', copy => {
      copy.notes['knowledge.md'] = (copy.notes['knowledge.md'] ?? '') + '\n- ' + abstract(req)
    })
    return { route, revision }
  }
  async recordEditLearning(input: { scope: string; original: string; edited: string; sourceId: string }) {
    await this.ledger.change(this.key(input.scope), undefined, 'owner', 'edit', copy => {
      copy.notes['examples.md'] = (copy.notes['examples.md'] ?? '') + '\n- ' + input.original + ' → ' + input.edited
    })
  }
  async previewInjection(scope: string, kind?: 'dm' | 'group', account = this.account) {
    const layers = new Set(['shared'])
    if (scope.startsWith('conv:')) layers.add(this.channel + ':default')
    layers.add(scope)
    const states = [...layers].map(key => this.ledger.workspace(this.key(key, account)))
    return { ...inject(states, this.skills.preview().xml, kind), revision: states.reduce((n, layer) => n + layer.revision, 0) }
  }
}
