import { randomUUID } from 'crypto';
import { executorIdentity } from '../connection.js';
import { buildReviewInput, type ReviewBackground, type ReviewInput } from './review.js';

export interface Approval {
  id: string; task_id: string; session_id: string; tool: string; args: Record<string, any>; cwd: string; created_at: string;
  executor_id?: string;
  /**
   * What the approver is shown: the call, plus the user's own request when one
   * is available. Kept beside `args` rather than replacing it because the
   * decision endpoint and the audit both still need the object.
   */
  review?: ReviewInput;
}
export class ApprovalManager {
  private pending = new Map<string, { value: Approval; settle: (allowed: boolean) => void }>();
  list(sessionId = ''): Approval[] {
    return [...this.pending.values()].map(item => item.value).filter(item => !sessionId || item.session_id === sessionId);
  }
  decide(id: string, allowed: boolean, executorId = ''): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    const owner = entry.value.executor_id;
    if (owner && executorId && owner !== executorId) return false;
    entry.settle(allowed);
    return true;
  }
  async request(taskId: string, sessionId: string, tool: string, args: Record<string, any>, cwd: string, signal?: AbortSignal, background?: ReviewBackground): Promise<void> {
    signal?.throwIfAborted();
    // Built before the prompt is published, and allowed to throw: an approval
    // question that misdescribes the call is worse than no question, so a call
    // that cannot be shown faithfully is refused here rather than asked about.
    const review = buildReviewInput({ tool, args, cwd, background });
    const id = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pending.delete(id); };
      const abort = () => { clean(); reject(signal?.reason || new Error('Task cancelled')); };
      const timer = setTimeout(() => { clean(); reject(new Error('Permission request expired after 10 minutes')); }, 600000);
      this.pending.set(id, {value:{ id, task_id:taskId, session_id:sessionId, tool, args, cwd, review, created_at:new Date().toISOString(), executor_id: executorIdentity() || undefined },
        settle: allowed => { clean(); allowed ? resolve() : reject(new Error(`User denied permission for ${tool}`)); }});
      signal?.addEventListener('abort', abort, {once:true});
      if (signal?.aborted) abort();
    });
  }
}
