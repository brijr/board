/** What an agent is told about the choices its card had no room for, or null when all of them are on it. */
export function noRoomNote(sent: readonly string[] | undefined, card: { choices: readonly string[] }): string | null {
  const off = (sent ?? []).filter((c) => c.trim()).slice(card.choices.length);
  if (off.length === 0) return null;
  return `A card holds ${card.choices.length} choices, so the human can't see ${off.map((c) => `"${c.trim()}"`).join(", ")}. Ask about the rest on a second card.`;
}

/**
 * Every way to read a reply as choices ticked together. The board sends those with a comma between
 * them, and a choice can have one of its own. None when it is something they wrote themselves.
 */
export function ticks(choices: readonly string[], said: string): string[][] {
  return choices.flatMap((c, i) => {
    if (said === c) return [[c]];
    return said.startsWith(`${c}, `) ? ticks(choices.slice(i + 1), said.slice(c.length + 2)).map((more) => [c, ...more]) : [];
  });
}
