import type { DatabaseSync } from 'node:sqlite'
import { ChannelService } from '../im-core/channel-service.ts'
import type { DraftSessionRunner } from '../brain/draft-runner-port.ts'
import { createBrain } from '../brain/orchestrator.ts'
import type { Generate } from '../brain/memory-port.ts'
import { identity, asAdapter } from '../channels/dingtalk/mapper.ts'
import type { Connection } from './dws.ts'
export { DingTalkError } from './errors.ts'

/** M0 constructor retained for hosts which inject their own database and test bridge. */
export class DingTalk extends ChannelService {
  constructor(db: DatabaseSync, atomic: <T>(work: () => T) => T, connection: Connection | undefined,
    generate: Generate, memoryPath?: string, now = Date.now, reconnectMs = 2000,
    report: (error: unknown) => void = () => {}, selectedProfile?: string, expected = !!connection,
    digest?: string, catchupRetryMs = 10_000, modelJobs = true, reviewTimeoutMs?: number,
    draftRunner?: DraftSessionRunner) {
    const brain = createBrain(memoryPath, generate, 'dingtalk', modelJobs, report, draftRunner)
    const adapter = connection && asAdapter(connection)
    super(db, atomic, adapter, identity, brain, brain.memory, now, reconnectMs, report, selectedProfile, expected,
      digest, catchupRetryMs, modelJobs, reviewTimeoutMs)
  }
}
