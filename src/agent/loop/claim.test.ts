import test from 'node:test';
import assert from 'node:assert/strict';
import { claimInput } from './claim.js';

const skills = (names: string[]) => ({ get: (name: string) => (names.includes(name) ? { name } : undefined) });

const claim = (over: Partial<Parameters<typeof claimInput>[0]> = {}) => claimInput({
  prompt: 'do the thing',
  agentType: undefined,
  defaultAgentType: 'general',
  skillsEnabled: true,
  skills: skills([]),
  ...over,
});

test('the configured default runs when no type is given', () => {
  assert.equal(claim().type, 'general');
  assert.equal(claim({ defaultAgentType: 'code' }).type, 'code');
});

test('an explicit type wins, but the literal word "default" means "use the default"', () => {
  assert.equal(claim({ agentType: 'code', defaultAgentType: 'general' }).type, 'code');
  assert.equal(claim({ agentType: 'default', defaultAgentType: 'code' }).type, 'code');
});

test('a slash on a registered skill strips it and keeps the rest as the prompt', () => {
  const result = claim({ prompt: '/reviewer check the diff', skills: skills(['reviewer']) });
  assert.equal(result.forceSkill, 'reviewer');
  assert.equal(result.prompt, 'check the diff');
});

test('a bare slash skill gets a standard-output instruction rather than an empty prompt', () => {
  const result = claim({ prompt: '/reviewer', skills: skills(['reviewer']) });
  assert.equal(result.forceSkill, 'reviewer');
  assert.match(result.prompt, /standard output for this request/);
  assert.ok(result.prompt.length > 0, 'an empty prompt would fail as "model returned nothing"');
});

test('a slash on an unregistered skill is ordinary text, not a failed invocation', () => {
  const prompt = '/usr/local/bin/node is missing';
  const result = claim({ prompt, skills: skills([]) });
  assert.equal(result.forceSkill, '');
  assert.equal(result.prompt, prompt, 'the message must be delivered unchanged');
});

test('an agent type that names a skill is an implicit invocation', () => {
  const result = claim({ agentType: 'reviewer', defaultAgentType: 'general', skills: skills(['reviewer']) });
  assert.equal(result.forceSkill, 'reviewer');
  assert.equal(result.prompt, 'do the thing');
});

test('an explicit slash is not overridden by the type also naming a skill', () => {
  const result = claim({
    prompt: '/alpha go',
    agentType: 'beta',
    defaultAgentType: 'general',
    skills: skills(['alpha', 'beta']),
  });
  assert.equal(result.forceSkill, 'alpha');
  assert.equal(result.prompt, 'go');
});

test('skills disabled means no slash parsing at all, even for a registered skill', () => {
  const result = claim({ prompt: '/reviewer check', skillsEnabled: false, skills: skills(['reviewer']) });
  assert.equal(result.forceSkill, '');
  assert.equal(result.prompt, '/reviewer check');
});

test('a general type never becomes an implicit skill, even if one is registered under that name', () => {
  const result = claim({ agentType: 'general', defaultAgentType: 'general', skills: skills(['general']) });
  assert.equal(result.forceSkill, '');
});

test('there is always a type, even with nothing configured', () => {
  assert.equal(claim({ defaultAgentType: '' }).type, 'general');
});
