import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { conflict, missing, type ArchiveStore } from './archive-store.ts'
import type { PanelProof } from './approval.ts'
import { ImError } from './errors.ts'
import type { ReviewService } from './review-service.ts'
import { normalizeOutbound } from './text.ts'

export const groupPlan = z.object({
  profile: z.string().min(1), name: z.string().trim().min(1).max(128),
  members: z.array(z.string().regex(/^[\w.+=@-]{1,256}$/)).min(1).max(100),
  opening: z.string().max(24000).transform(normalizeOutbound).refine(text => !!text.trim()),
}).strict()
interface Row {
  id: string; profile: string; plan: string; stage: 'ready' | 'creating' | 'opening' | 'sent' | 'delivery_unknown'
  conversation: string | null
}

/** A lost create response stays 'creating' for manual reconciliation. Never infer a failed creation. */
export class GroupCreateFSM {
  constructor(private readonly store: ArchiveStore, private readonly review: ReviewService) {}
  private get(id: string) {
    const row = this.store.one<Row>('SELECT * FROM im_group WHERE id=? AND profile=?', id, this.store.profile() ?? '')
    if (!row) throw missing()
    return row
  }
  pending() {
    return this.store.rows<{ id: string; stage: string; openConversationId: string | null }>(
      "SELECT id,stage,conversation AS openConversationId FROM im_group WHERE profile=? AND stage NOT IN ('sent','ready')",
      this.store.profile() ?? '')
  }
  prepare(input: z.input<typeof groupPlan>, auth: PanelProof) {
    const plan = groupPlan.parse(input)
    const gate = this.review.gate
    const session = gate.approval.session(auth)
    this.store.readyAccount(plan.profile)
    if (!this.store.adapter?.createGroup) throw new ImError(503, 'offline')
    if (!gate.verifyContent(plan.opening, [], { profile: plan.profile, category: 'group' }).ok) throw new ImError(409, 'blocked_for_review')
    const id = randomUUID()
    const value = JSON.stringify(plan)
    const { grant } = gate.issueGrant(session, JSON.stringify([id, value]))
    this.store.run("INSERT INTO im_group VALUES(?,?,?,'ready',NULL)", id, plan.profile, value)
    return { id, grant }
  }
  async create(id: string, grant: string, auth: PanelProof) {
    const row = this.get(id)
    const gate = this.review.gate
    const session = gate.approval.session(auth)
    const account = this.store.readyAccount(row.profile)
    const plan = groupPlan.parse(JSON.parse(row.plan))
    gate.authorizeAndConsume(session, grant, JSON.stringify([id, row.plan]))
    if (!gate.verifyContent(plan.opening, [], { profile: plan.profile, category: 'group' }).ok) throw new ImError(409, 'blocked_for_review')
    if (!this.store.run("UPDATE im_group SET stage='creating' WHERE id=? AND stage='ready'", id).changes) throw conflict()
    const conversation = await this.store.adapter!.createGroup!(account, plan.name, plan.members)
    if (!conversation?.trim()) throw conflict()
    this.store.atomic(() => {
      this.store.run("UPDATE im_group SET stage='opening', conversation=? WHERE id=?", conversation, id)
      this.store.run("INSERT OR IGNORE INTO dt_conversation(profile,id,kind,title) VALUES(?,?,'group',?)",
        row.profile, conversation, plan.name)
    })
    return this.resume(id, auth)
  }
  async resume(id: string, auth: PanelProof) {
    this.review.checkPanel(auth)
    const row = this.get(id)
    if (row.stage !== 'opening' || !row.conversation) throw conflict()
    const { opening } = groupPlan.parse(JSON.parse(row.plan))
    const input = { profile: row.profile, clientMsgId: 'opening-' + id, text: opening }
    const { grant } = this.review.approve(row.conversation, 'manual', input, auth)
    const { state } = await this.review.manual(row.conversation, input, auth, grant)
    if (state === 'sent' || state === 'delivery_unknown') this.store.run('UPDATE im_group SET stage=? WHERE id=?', state, id)
    return { openConversationId: row.conversation, state }
  }
}
