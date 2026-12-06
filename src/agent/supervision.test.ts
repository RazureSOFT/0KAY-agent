import test from 'node:test';
import assert from 'node:assert/strict';
import { DeliverySupervisor, refusalKind, supervisionDirective } from './supervision.js';
import { platformBlock } from './guard.js';

test('doom-loop: repeated identical calls escalate delivery to RED', () => {
  const s = new DeliverySupervisor({ repeatThreshold: 3 });
  for (let i = 0; i < 3; i++) s.recordToolCall('shell', { command: 'ls -la' }, false);
  const report = s.evaluateDelivery('done');
  assert.equal(report.status, 'RED');
  assert.ok(report.repeats >= 3);
  assert.ok(report.reasons.some((r) => r.includes('Suspect loop')));
});

test('unverified mutation: edits with no evidence yield YELLOW', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('edit', { path: 'a.ts', oldString: 'x', newString: 'y' }, true);
  s.recordToolCall('write', { path: 'b.ts', content: 'z'.repeat(500) }, true);
  const report = s.evaluateDelivery('implemented');
  assert.equal(report.status, 'YELLOW');
  assert.equal(report.mutations, 2);
  assert.deepEqual(report.evidence, []);
});

test('verified mutation: a test run turns the delivery GREEN', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('edit', { path: 'a.ts', oldString: 'x', newString: 'y' }, true);
  s.recordToolCall('shell', { command: 'npm test' }, true);
  s.recordToolCall('shell', { command: 'npx tsc --noEmit' }, true);
  const report = s.evaluateDelivery('done');
  assert.equal(report.status, 'GREEN');
  assert.ok(report.evidence.includes('test'));
  assert.ok(report.evidence.includes('typecheck'));
});

test('evidence detection is case-insensitive and covers go/python/cargo', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('shell', { command: 'cd core && go test ./...' }, true);
  s.recordToolCall('shell', { command: 'python -m pytest tests -q' }, true);
  s.recordToolCall('shell', { command: 'cargo test' }, true);
  s.recordToolCall('shell', { command: 'gofmt -l .' }, true);
  assert.deepEqual(new Set(s.evaluateDelivery('x').evidence), new Set(['test', 'lint']));
});

test('mutating-tool classification and arg normalization are stable', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('write', '{"path":"a","content":"' + 'A'.repeat(1000) + '"}', true);
  s.recordToolCall('read', '{"path":"a"}', true);
  assert.equal(s.toolCallCount, 2);
  assert.equal(s.report().mutations, 1);
});

test('no-mutation, no-evidence delivery is GREEN with an informational warning', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('read', { path: 'README.md' }, true);
  const report = s.evaluateDelivery('the file describes X');
  assert.equal(report.status, 'GREEN');
  assert.equal(report.warnings.length, 1);
});

test('reset clears the trace', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('edit', { path: 'a' }, true);
  s.reset();
  assert.equal(s.toolCallCount, 0);
});

test('directive carries the runtime delivery gate belief', () => {
  const d = supervisionDirective();
  assert.ok(d.includes('Delivery rules'));
  assert.ok(d.includes('evidence'));
});

// The fingerprint rule above only catches a call repeated byte for byte. The
// failure that motivated this was a model that kept trying to list a directory
// and kept failing — ten attempts, each worded differently, so every
// fingerprint was unique and the gate stayed quiet until the end.

test('doom-loop: the same tool failing repeatedly trips a mid-run warning', () => {
  const s = new DeliverySupervisor();
  const commands = ['dir /b /s', 'dir /s', 'ls -R', 'find . -type f', 'Get-ChildItem -Recurse'];
  let signal = null;
  for (const command of commands) {
    s.recordToolCall('bash', { command }, false);
    signal = s.checkpoint() || signal;
  }
  assert.ok(signal, 'a run of differently-worded failures should have been noticed');
  assert.equal(signal!.tool, 'bash');
  assert.equal(signal!.level, 1);
  assert.ok(signal!.directive.includes('bash'));
  assert.ok(signal!.directive.includes(String(signal!.count)));
});

test('doom-loop: a warning is not repeated at the same depth', () => {
  const s = new DeliverySupervisor();
  for (let i = 0; i < 4; i++) s.recordToolCall('bash', { command: `attempt ${i}` }, false);
  assert.ok(s.checkpoint(), 'the fourth consecutive failure should warn');
  assert.equal(s.checkpoint(), null, 'asking twice at the same count must stay quiet');
  // The model ignored it and failed once more: still too early for the second
  // warning, which waits for two more failures so a recovering model is not
  // nagged.
  s.recordToolCall('bash', { command: 'attempt 5' }, false);
  assert.equal(s.checkpoint(), null);
  s.recordToolCall('bash', { command: 'attempt 6' }, false);
  const second = s.checkpoint();
  assert.ok(second, 'six failures should escalate');
  assert.equal(second!.level, 2);
});

test('a model that is debugging is not accused of looping', () => {
  const s = new DeliverySupervisor();
  // Failure, then a different action, repeatedly: this is work, not a loop. The
  // run is broken by every success and by every different tool.
  for (let i = 0; i < 5; i++) {
    s.recordToolCall('bash', { command: `pytest -k case${i}` }, false);
    s.recordToolCall('edit', { path: 'src/a.py', oldString: `x${i}`, newString: `y${i}` }, true);
  }
  assert.equal(s.checkpoint(), null);
});

test('a success clears the run', () => {
  const s = new DeliverySupervisor();
  for (let i = 0; i < 4; i++) s.recordToolCall('bash', { command: `try ${i}` }, false);
  s.recordToolCall('bash', { command: 'ls' }, true);
  assert.equal(s.checkpoint(), null, 'the run ended, so nothing is stuck');
});

test('reset clears the nudge bookkeeping too', () => {
  const s = new DeliverySupervisor();
  for (let i = 0; i < 4; i++) s.recordToolCall('bash', { command: `try ${i}` }, false);
  assert.ok(s.checkpoint());
  s.reset();
  for (let i = 0; i < 4; i++) s.recordToolCall('bash', { command: `again ${i}` }, false);
  assert.equal(s.checkpoint()!.level, 1, 'a new task starts at the polite level');
});

// "Failed" is three different problems. The advice has to match the problem, or
// the nudge sends the model to fix the wrong thing: a target refusing you is not
// a typo, and a platform rule is not something another technique gets around.

test('a target refusal is attributed to the target, not to the command', () => {
  assert.equal(refusalKind(false, 'HTTP/1.1 403 Forbidden'), 'target');
  assert.equal(refusalKind(false, 'rate limit exceeded, retry later'), 'target');
  assert.equal(refusalKind(false, 'Permission denied (publickey)'), 'target');
  assert.equal(refusalKind(false, 'gcc: error: unknown option -Q'), undefined);
  assert.equal(refusalKind(true, 'HTTP/1.1 403 Forbidden'), undefined, 'a success is not a refusal');
});

test('a platform refusal is not filed as the target blocking you', () => {
  // The platform message contains "forbidden", so a single regex would put it in
  // the wrong bucket and the model would go looking for another way past a rule
  // that refuses every way.
  const message = platformBlock('bash: refused by rule "no-delete"');
  assert.equal(refusalKind(false, message), 'platform');
});

test('a refusal run gives advice about technique, not about the command', () => {
  const s = new DeliverySupervisor();
  for (let i = 0; i < 4; i++) {
    s.recordToolCall('bash', { command: `curl -s https://t/x${i}` }, false, undefined, 'HTTP/1.1 403 Forbidden');
  }
  const signal = s.checkpoint();
  assert.ok(signal);
  assert.match(signal!.directive, /refused by the target/);
  assert.match(signal!.directive, /Change technique/);
});

test('a platform refusal run says no technique will work', () => {
  const s = new DeliverySupervisor();
  for (let i = 0; i < 4; i++) {
    s.recordToolCall('bash', { command: `rm -rf build${i}` }, false, undefined, platformBlock('rule "no-delete"'));
  }
  const signal = s.checkpoint();
  assert.ok(signal);
  assert.match(signal!.directive, /refused by 0KAY itself/);
  assert.match(signal!.directive, /ask the user/);
});

test('the report counts refusals by who made them', () => {
  const s = new DeliverySupervisor();
  s.recordToolCall('bash', { command: 'curl https://t/a' }, false, undefined, 'HTTP/1.1 403 Forbidden');
  s.recordToolCall('bash', { command: 'rm -rf /' }, false, undefined, platformBlock('no-delete'));
  s.recordToolCall('bash', { command: 'ls' }, true, undefined, 'a.ts b.ts');
  const report = s.report();
  assert.deepEqual(report.refusals, { platform: 1, target: 1 });
  assert.ok(report.warnings.some((w) => /refused by the target/.test(w)));
  assert.ok(report.warnings.some((w) => /refused by 0KAY itself/.test(w)));
});
