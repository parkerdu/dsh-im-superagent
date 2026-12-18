import { createHash, randomUUID } from 'node:crypto'
import { AccountMemoryStore, MemoryConflict, type SoulProposalRecord } from './store.ts'

export interface SoulDoc {
  raw: string
  identity: string
  principles: string[]
  neverRules: string[]
  revision: number
  sha256: string
}

export interface SoulProposal {
  proposalId: string
  before: string
  after: string
  addedRule: string
}

export const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

/** Parse SOUL.md into structured Identity / Principles / Never sections while preserving raw text. */
export function parseSoul(raw: string, revision = 0): SoulDoc {
  const identityLines: string[] = []
  const principles: string[] = []
  const neverRules: string[] = []
  let section: 'identity' | 'principles' | 'never' = 'identity'
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || /^#\s+/.test(trimmed)) continue
    if (/^##\s*(?:我是谁|身份|Identity)(?:\s|$|[（(：:])/i.test(trimmed)) { section = 'identity'; continue }
    if (/^##\s*(?:工作方式|协作原则|原则|Principles|Style)(?:\s|$|[（(：:])/i.test(trimmed)) { section = 'principles'; continue }
    if (/^##\s*(?:绝不越界|绝对红线|红线|Never)(?:\s|$|[（(：:])/i.test(trimmed)) { section = 'never'; continue }
    const item = trimmed.replace(/^[-*]\s+/, '').trim()
    if (!item) continue
    if (section === 'identity') identityLines.push(item)
    else if (section === 'principles') principles.push(item)
    else neverRules.push(item)
  }
  return {
    raw,
    identity: identityLines.join('\n'),
    principles,
    neverRules,
    revision,
    sha256: sha256Hex(raw),
  }
}

/** Extract deterministic Never guards from SOUL.md for OutboundGate hard enforcement. */
export function extractHardGuards(raw: string): string[] {
  return parseSoul(raw).neverRules
}

function appendSoulRule(before: string, rule: string, isNever: boolean): string {
  const clean = rule.replace(/\r?\n+/g, ' ').trim()
  const base = before.trim()
  if (!base) {
    return isNever
      ? `# 灵魂\n\n## 我是谁\n\n## 工作方式\n\n## 绝不越界\n- ${clean}\n`
      : `# 灵魂\n\n## 我是谁\n\n## 工作方式\n- ${clean}\n\n## 绝不越界\n`
  }
  const targetHeading = isNever
    ? /^##\s*(?:绝不越界|绝对红线|红线|Never)(?:\s|$|[（(：:]).*$/im
    : /^##\s*(?:工作方式|协作原则|原则|Principles|Style)(?:\s|$|[（(：:]).*$/im
  const match = targetHeading.exec(base)
  if (!match) {
    const heading = isNever ? '## 绝不越界' : '## 工作方式'
    return `${base}\n\n${heading}\n- ${clean}\n`
  }
  const afterHeading = match.index + match[0].length
  const rest = base.slice(afterHeading)
  const nextHeading = /\r?\n##\s+/.exec(rest)
  const insertAt = nextHeading ? afterHeading + nextHeading.index : base.length
  const prefix = base.slice(0, insertAt).trimEnd()
  const suffix = base.slice(insertAt)
  return `${prefix}\n- ${clean}${suffix ? '\n' + suffix.replace(/^\r?\n/, '\n') : '\n'}`
}

/** Owner-only store for SOUL.md and pending soul update proposals. */
export class SoulStore {
  constructor(private readonly store: AccountMemoryStore) {}

  read(): SoulDoc {
    const account = this.store.readAccount()
    return parseSoul(account.soul, account.revision)
  }

  hardGuards(): string[] {
    return extractHardGuards(this.store.readAccount().soul)
  }

  async saveByOwner(raw: string, baseRevision?: number): Promise<{ revision: number; sha256: string; soul: SoulDoc }> {
    const normalized = raw.replace(/\r\n?/g, '\n').trimEnd()
    const content = normalized ? normalized + '\n' : ''
    const { revision } = await this.store.commit('owner', baseRevision, '更新灵魂', draft => {
      draft.soul = content
    })
    const soul = parseSoul(content, revision)
    return { revision, sha256: soul.sha256, soul }
  }

  proposeDiff(feedback: string, rationale = ''): SoulProposal {
    const clean = feedback.replace(/\r?\n+/g, ' ').trim()
    const before = this.store.readAccount().soul
    const isNever = /绝不|禁止|不得|不要说|不能出现|不能|严禁|红线|越界|never|forbid|must not/i.test(clean)
    const after = appendSoulRule(before, clean, isNever)
    const record: SoulProposalRecord = {
      proposalId: randomUUID(),
      before,
      after,
      addedRule: clean,
      feedback: clean,
      rationale: rationale.trim(),
      createdAt: Date.now(),
    }
    this.store.saveProposal(record)
    return { proposalId: record.proposalId, before: record.before, after: record.after, addedRule: record.addedRule }
  }

  async confirmProposal(proposalId: string, baseRevision?: number, editedAfter?: string): Promise<{ revision: number; sha256: string; soul: SoulDoc }> {
    const proposal = this.store.getProposal(proposalId)
    if (!proposal) throw new MemoryConflict('missing_proposal')
    const nextContent = (editedAfter ?? proposal.after).replace(/\r\n?/g, '\n').trimEnd()
    const content = nextContent ? nextContent + '\n' : ''
    const { revision } = await this.store.commit('owner', baseRevision, '确认更新灵魂', draft => {
      draft.soul = content
    })
    this.store.deleteProposal(proposalId)
    const soul = parseSoul(content, revision)
    return { revision, sha256: soul.sha256, soul }
  }

  listProposals() {
    return this.store.listProposals()
  }
}
