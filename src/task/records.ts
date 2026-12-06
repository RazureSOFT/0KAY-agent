import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import {coreHeaders,coreFetch} from '../connection.js';

function redactRecord(value: any, depth = 0): any {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => redactRecord(entry, depth + 1));
  const out: Record<string, any> = {};
  for (const [key, entry] of Object.entries(value)) {
    if ((key === 'base64' || key === 'image') && typeof entry === 'string' && entry.length > 512) {
      out[key] = `[omitted ${entry.length} chars]`;
    } else {
      out[key] = redactRecord(entry, depth + 1);
    }
  }
  return out;
}

export class TaskRecorder {
  private file = path.join(process.env.AGENT_DATA_DIR || './data/agent', 'task-outbox.json');
  /**
   * Suffix for this recorder's temporary file.
   *
   * A fixed `.tmp` name is a collision waiting to happen: two processes writing
   * the same data dir — the agent and a test run, or two agents on one machine —
   * both write `task-outbox.json.tmp` and then both rename it, and whichever
   * renames second finds the file already gone. The rename target is still
   * shared, which is fine (last writer wins, no error); the staging file must
   * not be.
   */
  private readonly staging = `${process.pid}-${randomUUID().slice(0, 8)}`;
  private chain: Promise<void> = Promise.resolve();
  private pending: any[] | null = null;
  async record(event?: any): Promise<void> {
    const operation = this.chain.then(async () => {
      if (!this.pending) {
        try { this.pending = JSON.parse(await fs.readFile(this.file, 'utf8')); }
        catch (error: any) {
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
          if (error.code !== 'ENOENT') console.warn('[Agent] task outbox unreadable, resetting:', error.message);
          this.pending = [];
        }
      }
        if (event) {
          event={...event};for(const key of ['prompt','result','error','args','reasoning']) if(typeof event[key]==='string' && event[key].length>200000) event[key]=event[key].slice(0,200000)+'\n[record truncated]';
        this.pending!.push(event);
      }
      await this.save();
      const base = process.env.CORE_HTTP_ADDR || process.env.CORE_HTTP || 'http://127.0.0.1:8080';
      while (this.pending!.length) {
        try {
          const response = await coreFetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json',...coreHeaders() }, body: JSON.stringify(this.pending![0]), signal: AbortSignal.timeout(2000) });
          if (!response.ok && response.status !== 409) {
            if([400,413,422].includes(response.status)) {
              await fs.appendFile(`${this.file}.rejected.jsonl`,JSON.stringify({event:this.pending![0],status:response.status})+'\n','utf8');
            } else break;
          }
        } catch { break; }
        this.pending!.shift();
        await this.save();
      }
    });
    this.chain = operation.catch(error => console.error('Task ledger persistence failed:', error));
    return operation;
  }
  private async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${this.staging}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(this.pending), 'utf8');
    await fs.rename(temporary, this.file);
  }
  async run<T>(kind: string, prompt: string, parentId: string, sessionId: string, operation: () => Promise<T>, taskId?: string, args?: string): Promise<T> {
    const event = { task_id: taskId || `agent-${kind}:${randomUUID()}`, caller_id: 'agent', kind, prompt, args: args || '', parent_id: parentId, session_id: sessionId, state: 'running' };
    await this.record(event);
    try {
      const result: any = await operation();
      await this.record({ ...event, state: result?.success === false ? 'failed' : 'done', result: JSON.stringify(redactRecord(result)), error: result?.error || '' });
      return result;
    } catch (error: any) {
      await this.record({ ...event, state: error.name === 'AbortError' || /cancelled/i.test(error.message) ? 'cancelled' : 'failed', error: error.message });
      throw error;
    }
  }
}

export const taskRecorder = new TaskRecorder();
