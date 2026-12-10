/** A structured review, authorization, connectivity, or missing-record error for the panel. */
export class DingTalkError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503,
    readonly code: 'missing' | 'conflict' | 'stale' | 'offline' | 'undo_expired' | 'approval_required' | 'approval_invalid' | 'peer_id_required') {
    super(code)
  }
}
