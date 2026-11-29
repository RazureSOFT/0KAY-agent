// What one step sends to the model.
//
// This was inline in the loop body, which made it the single hardest thing in
// the file to reason about: the ordering of eleven string fragments, and the
// question of which of them may live in the cacheable prefix, was decided by
// reading forty lines of concatenation.
//
// The rule is short enough to state once:
//
//   The system prompt is the cacheable head. Anything that changes between
//   steps — the iteration counter, the todo list, the intent ledger, the fact
//   block, plugin text — goes at the *end* of the message list, where it is
//   also the newest content and costs full price either way.
//
// Getting that backwards is what the old code did, and it is invisible: a
// prompt with a per-turn counter in it still produces a correct answer, just a
// full-price one. Measured before the fix: 14% of prompt tokens cached, with the
// cached share pinned at 4096 while the prompt grew past 36k.

import type { Message } from '../../provider/mocr.js';

/** The fragments a step wants to say, before they are placed. */
export interface StepFragments {
  /** The base system prompt: identity, tool surface, standing rules. */
  baseSystem: string;
  /** Appended to the system prompt; must be stable across steps. */
  minimalMode: boolean;
  /** Free-form policy text derived from settings, not from the turn. */
  runtimeDirectives?: string;
  /** The library's learned-rule block for this workspace. */
  libraryBlock?: string;
  /** 1-based, for the reader and for the model's sense of progress. */
  iteration: number;
  todoBlock?: string;
  workspaceNote?: string;
  gateDirective?: string;
  intentBlock?: string;
  simuBlock?: string;
  factBlock?: string;
  extensionBlock?: string;
  turnExtension?: string;
}

export interface AssembledRequest {
  /** Byte-identical across steps when nothing about the task changed. */
  stableSystem: string;
  /** Everything that changes between steps. Empty when there is nothing. */
  volatileSuffix: string;
  /** The history plus, when non-empty, the volatile tail as one more user turn. */
  messages: Message[];
}

/**
 * Build the request.
 *
 * The volatile tail is appended as a **fresh** message on every step, never
 * merged into an existing one. Merging would rewrite bytes from an earlier turn,
 * which breaks the provider's cache exactly where the conversation starts — the
 * opposite of the intent.
 */
export function assembleRequest(history: Message[], fragments: StepFragments, languageNote: string, minimalDirective: string, thinkingDirective: string): AssembledRequest {
  // --- the cacheable head ------------------------------------------------
  // `languageNote` and the two directives are computed from settings, so they
  // are stable for the life of the task and belong in the prefix.
  const tail = fragments.minimalMode
    ? `\n${languageNote} Continue until complete or cancelled. Ask the user with question when blocked; do not repeat failing actions without new evidence. ${thinkingDirective}\n\n${minimalDirective}`
    : `\n${languageNote}\nContinue until complete or cancelled. Ask the user with question when blocked; do not repeat failing actions without new evidence. ${thinkingDirective}`;
  const stableSystem = fragments.baseSystem
    + tail
    + (fragments.runtimeDirectives ? '\n\n' + fragments.runtimeDirectives : '')
    + (fragments.libraryBlock ? '\n\n' + fragments.libraryBlock : '');

  // --- the volatile tail -------------------------------------------------
  // Order is the reader's: progress first, then what is settled, then what is
  // merely policy. A reader looking for "where are we" should not have to skip
  // past a plugin's paragraph.
  const volatileSuffix = [
    `Iteration ${fragments.iteration}.`,
    fragments.todoBlock || '',
    fragments.workspaceNote ? `Workspace context:\n${fragments.workspaceNote}` : '',
    fragments.gateDirective || '',
    fragments.intentBlock || '',
    fragments.simuBlock || '',
    fragments.factBlock || '',
    fragments.extensionBlock || '',
    fragments.turnExtension || '',
  ].filter(Boolean).join('\n\n');

  const messages: Message[] = volatileSuffix
    ? [...history, { role: 'user', content: volatileSuffix }]
    : [...history];

  return { stableSystem, volatileSuffix, messages };
}
