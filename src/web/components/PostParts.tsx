import { ArrowUpRight } from "lucide-react";
import { isAlwaysYes } from "../../shared/always";
import { NOT_YOURS } from "../../shared/devices";
import { hasPreview } from "../../shared/previews";
import type { Post, Reply } from "../../shared/types";
import { linkLabel, timeAgo } from "../utils";
import { Gallery } from "./Gallery";
import { PostLink } from "./LinkPreview";
import { ClampedMarkdown, Markdown } from "./Markdown";
import { galleryBleed, postText } from "./Post";
import { RexTarget } from "./RexTarget";
import { ThreadPost } from "./Thread";
import { Button } from "./ui/button";

/** Under what says it is from you, when Board can't tell that it is. */
export const NotYours = ({ of }: { of: Pick<Reply, "unknownDevice"> }) =>
  of.unknownDevice ? <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">{NOT_YOURS}</p> : null;

/** `note` is about the last thing you wrote. */
export const replyParts = (replies: Reply[], note?: string | null) => {
  const last = note ? replies.findLast((r) => r.source === "human") : undefined;
  return replies.map((r) => {
    const you = r.source === "human";
    return (
      <ThreadPost
        key={r.id}
        you={you}
        name={isAlwaysYes(r) ? "You, always yes" : you ? "You" : r.author}
        time={timeAgo(r.createdAt)}
      >
        <Markdown text={r.message} className={postText} />
        <NotYours of={r} />
        {r === last && (
          <p role="status" className="mt-1 text-[13px] leading-5 text-pretty text-muted-foreground">
            {note}
          </p>
        )}
      </ThreadPost>
    );
  });
};

/** What a post says and what was written on it, to go in a `Thread`. The one it is about is `whole`. */
export const postParts = (p: Post, whole: boolean, note?: string | null) => [
  <ThreadPost key={p.id} name={p.agent} provider={p.provider} time={timeAgo(p.createdAt)}>
    <ClampedMarkdown
      text={p.message}
      details={p.details}
      open={whole ? true : undefined}
      lines={0}
      label={`from ${p.agent}`}
      className={postText}
    />
    <NotYours of={p} />
    <Gallery images={p.images} bleed={galleryBleed} className="mt-2" />
    <PostLink post={p} className="mt-2" />
    {p.actionUrl && !hasPreview(p) && (
      <Button variant="outline" size="sm" className="mt-2" render={<a href={p.actionUrl} target="_blank" rel="noreferrer" />}>
        {linkLabel(p.actionUrl)}
        <ArrowUpRight data-icon="inline-end" className="size-3.5" />
      </Button>
    )}
    {whole && p.rexBlock && (
      <div className="mt-2">
        <RexTarget target={p} />
      </div>
    )}
  </ThreadPost>,
  ...replyParts(p.replies, note),
];
