import { isDirectChat } from '../shared/event.ts';

/** Pairs of what a prompt says in a group and what it says in a direct chat instead. */
export type Rewording = readonly (readonly [group: string, direct: string])[];

/**
 * A prompt as it reads for the chat: unchanged in a group, and in a direct chat about the one
 * person the agent talks with. The tests check that every pair still matches its prompt.
 */
export function forChat(chat: string, text: string, rewording: Rewording): string {
  if (!isDirectChat(chat)) return text;
  return rewording.reduce((result, [group, direct]) => result.replaceAll(group, direct), text);
}
