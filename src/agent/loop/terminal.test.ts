import test from 'node:test'
import assert from 'node:assert/strict'
import { SETTLEMENT_DIRECTIVE, explainEmptyAnswer, type EmptyAnswerFacts } from './terminal.js'

/**
 * The note that replaces an empty answer.
 *
 * The rule it must not break: a turn that ran tools and wrote nothing is not a
 * turn that did nothing, and the note is the only thing that says so. The rule
 * it must also not break in the other direction: it may not imply the work
 * succeeded. Both are checked here.
 */

const facts = (over: Partial<EmptyAnswerFacts> = {}): EmptyAnswerFacts => ({
  stop: 'no_answer',
  toolCalls: 0,
  mutations: 0,
  refusals: { platform: 0, target: 0 },
  ...over,
})

test('the note always leads with the absence of text, so it is not mistaken for an answer', () => {
  assert.match(explainEmptyAnswer(facts()), /^_\(No answer text\./)
})

test('a turn that ran tools says how many, and whether anything changed', () => {
  const note = explainEmptyAnswer(facts({ toolCalls: 12, mutations: 3 }))
  assert.match(note, /12 tool calls ran, 3 of which changed files/)
})

test('a turn that changed nothing says so, rather than leaving it open', () => {
  const note = explainEmptyAnswer(facts({ toolCalls: 4 }))
  assert.match(note, /4 tool calls ran, none of which changed a file/)
})

test('no tool call at all is stated plainly', () => {
  assert.match(explainEmptyAnswer(facts()), /No tool call was made\./)
})

test('one call is not "1 calls"', () => {
  assert.match(explainEmptyAnswer(facts({ toolCalls: 1 })), /1 tool call ran/)
  assert.match(explainEmptyAnswer(facts({ toolCalls: 1, refusals: { platform: 1, target: 0 } })), /1 call was refused by 0KAY/)
})

test('refusals are split by who refused, because the advice differs', () => {
  // "0KAY refused it" means stop trying; "the target refused it" is a finding.
  // A single total would hide which one happened.
  const note = explainEmptyAnswer(facts({ toolCalls: 3, refusals: { platform: 2, target: 1 } }))
  assert.match(note, /2 calls were refused by 0KAY itself/)
  assert.match(note, /1 call was refused by the target, which is a result rather than an obstacle/)
})

test('a budget stop names the budget', () => {
  const note = explainEmptyAnswer(facts({ stop: 'budget', budget: 25, toolCalls: 25 }))
  assert.match(note, /reached its step budget of 25/)
  assert.match(note, /settlement round produced no text/)
})

test('an abort carries the cancellation reason when there is one', () => {
  assert.match(explainEmptyAnswer(facts({ stop: 'aborted', abortReason: 'user pressed stop' })), /cancelled: user pressed stop/)
  // Without a reason it still says it was cancelled rather than guessing one.
  assert.match(explainEmptyAnswer(facts({ stop: 'aborted' })), /It was cancelled\./)
})

test('a ceiling stop says it is a bug, not a limit the user set', () => {
  const note = explainEmptyAnswer(facts({ stop: 'ceiling', detail: '500 iterations' }))
  assert.match(note, /iteration ceiling \(500 iterations\), which is a bug rather than a budget/)
})

test('the note points at the trace, which is the only record of what ran', () => {
  assert.match(explainEmptyAnswer(facts({ toolCalls: 2 })), /What actually ran is in the trace above/)
})

test('the note never claims the work succeeded', () => {
  // The failure mode this guards: a friendly summary that reads as "all good"
  // when the turn was cancelled halfway through a destructive command.
  for (const stop of ['no_answer', 'budget', 'aborted', 'ceiling', 'overflow', 'finished'] as const) {
    const note = explainEmptyAnswer(facts({ stop, toolCalls: 5, mutations: 2, budget: 5 }))
    assert.ok(!/\b(success|succeeded|complete|completed successfully|all good)\b/i.test(note), `"${stop}" note claims success: ${note}`)
  }
})

test('the settlement directive tells the model to stop probing and to record first', () => {
  // Order matters: a settlement that opens with "summarise" produces a summary
  // of work that was never written down.
  const record = SETTLEMENT_DIRECTIVE.indexOf('record_fact')
  const summary = SETTLEMENT_DIRECTIVE.indexOf('ONE plain sentence')
  assert.ok(record > 0 && summary > record, 'record before summarise')
  assert.match(SETTLEMENT_DIRECTIVE, /will be refused the same way/, 'and it says retrying is pointless')
})
