import { useEffect, useRef, useState } from "react";
import { isTask } from "../../shared/tasks";
import type { Post } from "../../shared/types";
import { fetchPost } from "../api";
import { useIsPhone } from "../hooks";
import { useCover } from "../tabs";
import { Meta } from "./Icons";
import { PostPage, useBackCloses } from "./PostPage";
import { postParts } from "./PostParts";
import { Thread } from "./Thread";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";

interface LinkedPostProps {
  postId: string | null;
  onClose: () => void;
  /** Goes to the card of a question that is still open. */
  onAnswer: (postId: string) => void;
}

/** A post on the board that a task links to, to read over the task. */
export function LinkedPost({ postId, onClose, onAnswer }: LinkedPostProps) {
  const phone = useIsPhone();
  const [found, setFound] = useState<{ id: string; post: Post | null; error?: string } | null>(null);
  const [tries, setTries] = useState(0);
  // Still there while it slides away
  const last = useRef(postId);
  if (postId) last.current = postId;
  const id = last.current;

  useEffect(() => {
    if (!postId) return;
    const stop = new AbortController();
    setFound((f) => (f?.id === postId && f.post ? f : null));
    fetchPost(postId, stop.signal).then(
      (post) => setFound({ id: postId, post }),
      () => !stop.signal.aborted && setFound({ id: postId, post: null, error: "Could not reach Board." })
    );
    return () => stop.abort();
  }, [postId, tries]);

  const shown = found?.id === id ? found : null;
  const post = shown?.post;
  const isOpenQuestion = post && !post.resolvedAt && !isTask(post) && ["needs-you", "blocked", "todo"].includes(post.state);
  const title = post ? (post.repo ?? post.agent) : "Post";
  const body = post ? (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
        <Meta
          parts={[
            post.topic,
            post.branch,
            post.host,
            new Date(post.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
          ]}
        />
      </div>
      <Thread still>{postParts(post, true)}</Thread>
      {isOpenQuestion && (
        <Button className="mt-4 ml-12" onClick={() => onAnswer(post.id)}>
          Answer
        </Button>
      )}
    </>
  ) : shown ? (
    <div role="alert" className="flex items-center gap-2 text-[15px] leading-[21px] text-muted-foreground">
      {shown.error ?? "This post isn’t on the board any more."}
      {shown.error && (
        <Button variant="ghost" size="sm" onClick={() => setTries((n) => n + 1)}>
          Retry
        </Button>
      )}
    </div>
  ) : (
    <p role="status" className="text-[15px] leading-[21px] text-muted-foreground">
      Loading…
    </p>
  );

  return phone ? (
    <PostPage open={postId !== null} over onClose={onClose} title={title}>
      {body}
    </PostPage>
  ) : (
    <PostDialog open={postId !== null} onClose={onClose} title={title}>
      {body}
    </PostDialog>
  );
}

function PostDialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode }) {
  useBackCloses(open, onClose);
  useCover(open);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent data-post-page="" className="text-left sm:max-w-lg" initialFocus="content">
        <DialogHeader className="px-0 text-left">
          <DialogTitle className="truncate">{title}</DialogTitle>
        </DialogHeader>
        <div className="max-h-[70dvh] overflow-y-auto overscroll-contain">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
