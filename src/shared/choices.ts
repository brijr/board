/** What an agent is told about the choices its card had no room for, or null when all of them are on it. */
export function noRoomNote(sent: readonly string[] | undefined, card: { choices: readonly string[] }): string | null {
  const off = (sent ?? []).filter((c) => c.trim()).slice(card.choices.length);
  if (off.length === 0) return null;
  return `A card holds ${card.choices.length} choices, so the human can't see ${off.map((c) => `"${c.trim()}"`).join(", ")}. Ask about the rest on a second card.`;
}
