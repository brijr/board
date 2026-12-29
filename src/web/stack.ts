/** Where you are in the stack of cards that wait on you. */
export interface Stack {
  top: string | null;
  /** Moved past without an answer. The last of them is the first to come back. */
  passed: readonly string[];
  /** To bring to the top as soon as it is among the cards. */
  wanted?: string;
}

export const NEW_STACK: Stack = { top: null, passed: [] };

/** All the ids are given in the order the cards wait: questions first, the oldest on top. */
type Ids = readonly string[];

/** What you haven't been past yet, the next one first. */
const ahead = (stack: Stack, ids: Ids): string[] =>
  ids.filter((id) => id !== stack.top && !stack.passed.includes(id));

/** What comes up after the top card, the next one first. After the last one it goes round to the first. */
export const under = (stack: Stack, ids: Ids): string[] => [...ahead(stack, ids), ...stack.passed];

/** Whether going that way passes the end of the stack, and starts at the other one. */
export const goesRound = (stack: Stack, ids: Ids, by: 1 | -1): boolean =>
  (by === 1 ? ahead(stack, ids) : stack.passed).length === 0;

/**
 * The stack with the cards there are now. The top one stays there for as long as it waits, whatever
 * else comes or goes. After the last one, it starts again with the ones you moved past.
 */
export function fit(stack: Stack, ids: Ids): Stack {
  const { top, passed, wanted } = stack;
  const here = passed.filter((id) => ids.includes(id));
  if (wanted !== undefined) {
    return fit(ids.includes(wanted) ? { top: wanted, passed: here.filter((id) => id !== wanted) } : { top, passed }, ids);
  }
  if (top !== null && ids.includes(top)) return here.length === passed.length ? stack : { top, passed: here };
  const next = ahead({ top: null, passed: here }, ids)[0];
  if (next !== undefined) return { top: next, passed: here };
  return ids.length === 0 && top === null && passed.length === 0 ? stack : { top: ids[0] ?? null, passed: [] };
}

/** Moves on to the next card, or back to the one before, and round at either end. */
export function turn(stack: Stack, ids: Ids, by: 1 | -1): Stack {
  const { top, passed } = stack;
  const all = under(stack, ids);
  const next = by === 1 ? all[0] : (passed.at(-1) ?? all.at(-1));
  if (next === undefined || top === null) return stack;
  if (goesRound(stack, ids, by)) return { top: next, passed: by === 1 ? [] : [top, ...all.slice(0, -1)] };
  return { top: next, passed: by === 1 ? [...passed, top] : passed.slice(0, -1) };
}

/** Puts a card on top, and the one that was there right under it. */
export const show = (stack: Stack, id: string): Stack => ({ ...stack, wanted: id });

/** Moves the top card down among the others, as when it is left for later. */
export function putDown(stack: Stack, ids: Ids): Stack {
  const { top } = stack;
  return top === null || ids.length < 2 ? stack : fit(stack, ids.filter((id) => id !== top));
}
