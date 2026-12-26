/** What Settings and the command line are told about who has access. Never a key itself. */

/** A machine's only shows its T3 threads on the board, and takes what the board sends to them. */
export type AccessKind = "person" | "agent" | "machine";

export interface AccessEntry {
  id: string;
  kind: AccessKind;
  name: string;
  createdAt: string;
  usedAt: string | null;
  usedFrom: string | null;
}

export interface AccessState {
  /** Where the board can be opened on other networks. Empty while it is closed to them. */
  addresses: string[];
  /** The entry that this very request came in with, if it needed one. */
  you: string | null;
  entries: AccessEntry[];
}
