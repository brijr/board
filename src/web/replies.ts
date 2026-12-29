import { useRef, useState } from "react";
import type { Post } from "../shared/types";
import { errorText, newSendKey, replyToPost } from "./api";
import { withReply } from "./feed";
import { useDrafts } from "./hooks";

/** Writing on posts that are open to read. What you wrote goes out at once, and shows on the post before Board has it there. */
export function useReplies(storageKey: string, onRefresh: () => void) {
  const [drafts, setDraft] = useDrafts(storageKey);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
  const written = useRef<Record<string, string[]>>({});
  const [given, setGiven] = useState<Record<string, Post>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [unheard, setUnheard] = useState<Record<string, boolean>>({});

  /** `first` is for what has to get there before it. */
  async function sendReply(p: Post, words: string, resolve: boolean, first?: () => Promise<void>) {
    const text = words.trim();
    if (!text) return;
    setBusyId(p.id);
    setErrors((e) => ({ ...e, [p.id]: "" }));
    try {
      await first?.();
      const key = newSendKey();
      const earlier = written.current[p.id] ?? [];
      const back = await replyToPost(p, text, resolve, key, earlier);
      written.current[p.id] = [...earlier, key];
      if (back) setGiven((g) => ({ ...g, [p.id]: back }));
      setUnheard((u) => ({ ...u, [p.id]: back?.unreachable === true }));
      if (drafts[p.id]?.trim() === text) setDraft(p.id, "");
      setSent((n) => n + 1);
      onRefresh();
    } catch (err) {
      setErrors((e) => ({ ...e, [p.id]: `Not sent. ${errorText(err)}` }));
    } finally {
      setBusyId(null);
    }
  }

  return {
    drafts,
    setDraft,
    busyId,
    /** Goes up with each one. */
    sent,
    errors,
    /** The posts where nothing could wake the agent for what you wrote last. */
    unheard,
    sendReply,
    /** The keys of what you wrote on a post, which Board may not show yet. */
    writtenOn: (postId: string): string[] => written.current[postId] ?? [],
    latest: (p: Post): Post => withReply(p, given[p.id]),
  };
}
