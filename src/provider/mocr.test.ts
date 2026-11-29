/**
 * Which model calls may appear in the conversation.
 *
 * `MocrProvider.generate()` records every call as a `think` row, which is how the panel
 * shows what the model said and thought. That is right for the turn the user is reading
 * and wrong for a call the agent makes on its own behalf, because those calls carry the
 * parent's `taskId` — they have to, or cancellation stops reaching them — so their raw
 * replies land as child rows and get rendered as assistant prose.
 *
 * The visible symptom was a plan reviewer's verdict printed mid-conversation:
 *
 *   {"bytes":9925,"preview":"{\"feasibility\":62,\"confidence\":55,...}"}
 *
 * Characters of machine JSON shown as if the model had answered with it. These tests pin
 * the rule rather than the symptom: an internal call reaches the provider and returns
 * text, and records nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MocrProvider } from './mocr.js';

/**
 * A provider with the network stubbed out.
 *
 * `generateStream` is what actually talks to the model, so replacing it is enough — the
 * recording behaviour under test lives in `generate`, above it.
 */
function providerWith(replies: string[], recorded: Array<Record<string, unknown>>) {
  const provider = new MocrProvider({} as any);
  provider.recorder = {
    record: async (event: any) => {
      recorded.push(event);
      return event;
    },
  } as any;
  (provider as any).generateStream = async function* () {
    for (const text of replies) {
      yield { chunk: text, done: false, finishReason: '' };
    }
    yield { chunk: '', done: true, finishReason: 'FINISH_REASON_STOP', model: 'stub-model' };
  };
  return provider;
}

async function drain(provider: MocrProvider, request: Record<string, unknown>): Promise<string> {
  let text = '';
  for await (const chunk of provider.generate(request as any)) text += chunk.chunk || '';
  return text;
}

test('a normal turn is recorded, so the transcript still shows it', async () => {
  const recorded: Array<Record<string, unknown>> = [];
  const provider = providerWith(['hello', ' world'], recorded);
  const text = await drain(provider, { modelId: 'm', messages: [], taskId: 't1', sessionId: 's1' });

  assert.equal(text, 'hello world');
  assert.ok(recorded.length >= 2, 'expected at least the running row and the done row');
  assert.equal(recorded[0].kind, 'think');
  assert.equal(recorded[0].parent_id, 't1');
  const done = recorded.find((row) => row.state === 'done');
  assert.equal(done?.result, 'hello world');
});

test('an internal call records nothing, but still returns its text', async () => {
  const recorded: Array<Record<string, unknown>> = [];
  const provider = providerWith(['{"feasibility":62}'], recorded);
  const text = await drain(provider, { modelId: 'm', messages: [], taskId: 't1', sessionId: 's1', internal: true });

  // The reviewer's verdict has to come back — dropping the text would break the plan
  // gate instead of fixing the transcript.
  assert.equal(text, '{"feasibility":62}');
  assert.deepEqual(recorded, [], 'an internal call must not become a conversation row');
});

test('an internal call that fails records nothing either', async () => {
  const recorded: Array<Record<string, unknown>> = [];
  const provider = new MocrProvider({} as any);
  provider.recorder = { record: async (event: any) => { recorded.push(event); return event; } } as any;
  (provider as any).generateStream = async function* () {
    yield { chunk: 'partial', done: false, finishReason: '' };
    throw new Error('upstream 500');
  };

  await assert.rejects(
    () => drain(provider, { modelId: 'm', messages: [], taskId: 't1', internal: true }),
    /upstream 500/,
  );
  assert.deepEqual(recorded, [], 'a failed internal call must not leave a failed row behind');
});
