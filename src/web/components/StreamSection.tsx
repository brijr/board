import React, { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { cn } from "cn";
import { kindOf, type PostKind } from "../../shared/kinds";
import type { Post } from "../../shared/types";
import { commentsOn, lastBetweenYou } from "../comments";
import { foldIntoDone, groupRepeats, isAutoAnswered, lastSaid } from "../fold";
import { useIsPhone } from "../hooks";
import { usePreviews } from "../previews";
import { useReplies } from "../replies";
import { handoffLabel, timeAgo, unreachableNote } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Meta } from "./Icons";
import { plainText } from "./Markdown";
import { Gallery } from "./Gallery";
import { LinkCard, LinkLine } from "./LinkPreview";
import { ReplyForm } from "./ReplyForm";
import { galleryBleed, type RowStatus } from "./Post";
import { PostActions, SaveButton, atEdge } from "./PostActions";
import { postParts } from "./PostParts";
import { FeedRow, RowDivider, listClass } from "./Row";
import { PostPage } from "./PostPage";
import { AgentAvatar, Thread, ThreadPost, replyInThread } from "./Thread";

interface StreamSectionProps {
  posts: Post[];
  /** Show only these. */
  kind: PostKind | null;
  repoFilter: string | null;
  onRefresh: () => void;
  /** Which posts are on your own list, and as which task. */
  saved: ReadonlyMap<string, Post>;
  /** Puts a post there, or takes off the task it is. Not on a board that isn't yours to change. */
  onSave?: (post: Post, task: Post | undefined) => void;
}

/** What a post is, in a word. Only a word with color shows before the row is opened. */
function postState(p: Post): RowStatus {
  const plain = (label: string): RowStatus => ({ label, tone: "neutral" });
  if (p.state === "done") return plain("Done");
  if (p.state === "working") return plain("Progress");
  if (p.state === "note") return plain("Note");
  if (p.resolvedAt) {
    if (p.dismissed) return plain("Dismissed");
    if (isAutoAnswered(p)) return plain("Always yes");
    if (p.resolvedBy?.toLowerCase() === p.agent.toLowerCase()) return plain("Closed");
    if (lastSaid(p)) return plain("Answered");
    if (p.resolvedBy === "expired") return plain("Expired");
    if (p.resolvedBy?.startsWith("replaced by ")) return plain("Replaced");
    return plain(p.replies.length > 0 ? "Answered" : "Dismissed");
  }
  return p.state === "blocked"
    ? { label: "Blocked", tone: "danger" }
    : { label: "Needs you", tone: "warn" };
}

/** The feed: everything that happened, newest first. */
export function StreamSection({ posts: feed, kind, repoFilter, onRefresh, saved, onSave }: StreamSectionProps) {
  const animateLayout = useAnimateLayout();
  const phone = useIsPhone();
  const linkIn = usePreviews();
  const lastOpen = useRef<Post | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  /** The page was opened to write on it, not to read. */
  const [writing, setWriting] = useState(false);
  const { drafts, setDraft, busyId, sent, errors, unheard, latest, sendReply } = useReplies("bodo:drafts:stream", onRefresh);
  const posts = feed.map(latest);

  // A row you opened or are writing in doesn't disappear under you
  const held = (p: Post) => p.id === openId || Boolean(drafts[p.id]?.trim());
  // Asking for what is usually folded away unfolds it
  const { rows: unfolded, partsBy } = foldIntoDone(posts, kind && kind !== "done" ? () => true : held);
  const { rows, earlierBy } = groupRepeats(kind ? unfolded.filter((p) => kindOf(p) === kind) : unfolded, held);

  function comment(e: React.MouseEvent<HTMLElement>, p: Post) {
    const row = e.currentTarget.closest("[data-nav-item]");
    if (phone) {
      flushSync(() => {
        setOpenId(p.id);
        setWriting(true);
      });
    } else animateLayout(() => setOpenId(p.id));
    // In the same tap, or a phone won't bring up its keyboard
    const box = (phone ? document.querySelector("[data-post-page]") : row)?.querySelector<HTMLTextAreaElement>("[data-reply]");
    box?.focus({ preventScroll: true });
    box?.setSelectionRange(box.value.length, box.value.length);
    if (!phone) box?.closest("form")?.scrollIntoView({ block: "nearest" });
  }

  function renderPost(p: Post, asPage = false) {
    const state = postState(p);
    const { label } = state;
    const shownState = state.tone === "neutral" ? null : state;
    const name = (repoFilter ? null : p.repo) ?? p.agent;
    const open = openId === p.id;
    // The task from its start: what led up to this post, then the post
    const thread = open || asPage
      ? [...(partsBy.get(p.id) ?? []), ...(earlierBy.get(p.id) ?? []), p].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt)
        )
      : [];
    const inPlace = open && !phone;
    const onOpenChange = (next: boolean) => {
      const change = () => {
        setOpenId(next ? p.id : null);
        setWriting(false);
      };
      // On a phone it opens as a page, and nothing here moves
      if (phone) change();
      else animateLayout(change);
    };
    const all = [p, ...(partsBy.get(p.id) ?? [])];
    const link = linkIn(p);
    // Also when you saved what this one took in since
    const task = all.map((s) => saved.get(s.id)).find(Boolean);
    const save = onSave && {
      actor: p.agent,
      saved: Boolean(task),
      onSave: () => onSave(p, task),
    };
    // Only once it is open, since the feed can be long and dates are slow to write
    const meta = (open || asPage) && (
      <Meta
        parts={[
          label,
          handoffLabel(p, true),
          p.topic,
          p.branch,
          p.host,
          new Date(p.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
          p.touches.length > 0 && `changing ${p.touches.join(", ")}`,
        ]}
      />
    );

    const posts = <>{thread.flatMap((s) => postParts(s, s === p, s === p && unheard[p.id] ? unreachableNote("reply") : null))}</>;
    const replyForm = (className?: string) => (
      <ReplyForm
        label={`Reply to ${p.agent}`}
        placeholder={`Reply to ${p.agent}…`}
        quiet={!phone}
        className={className}
        value={drafts[p.id] || ""}
        onChange={(v) => setDraft(p.id, v)}
        // Whatever you add to a question is an answer its agent should get
        onSend={() => void sendReply(p, drafts[p.id] || "", p.state === "needs-you" || p.state === "blocked")}
        busy={busyId === p.id}
        error={errors[p.id]}
      />
    );

    return {
      posts,
      name,
      meta,
      replyForm,
      save,
      row: (
        <FeedRow
          key={p.id}
          motionId={`p:${p.id}`}
          label={`${label}: ${p.agent}${p.repo ? `, ${p.repo}` : ""}`}
          name={name}
          avatar={name === p.agent ? <AgentAvatar agent={p.agent} provider={p.provider} /> : undefined}
          status={shownState}
          time={timeAgo(p.createdAt)}
          note={handoffLabel(p)}
          text={plainText(p.message)}
          extra={
            p.images.length > 0 ? (
              <Gallery images={p.images} compact bleed={galleryBleed} className="mt-2" />
            ) : (
              link?.pictured && <LinkCard link={link} post={p} className="mt-2" />
            )
          }
          actions={
            <PostActions
              actor={p.agent}
              comments={all.reduce((n, s) => n + commentsOn(s).length, 0)}
              draft={Boolean(drafts[p.id]?.trim())}
              onComment={(e) => comment(e, p)}
              link={link && !link.pictured && <LinkLine link={link} post={p} />}
              saved={Boolean(task)}
              onSave={save?.onSave}
              className={p.images.length > 0 || link?.pictured ? "mt-2" : "mt-1"}
            />
          }
          under={lastBetweenYou(all)}
          open={inPlace}
          onOpenChange={onOpenChange}
          corner={inPlace && save && <SaveButton {...save} className={atEdge} />}
          meta={meta}
        >
          {inPlace && (
            <Thread>
              {posts}
              <ThreadPost key="reply" you>
                {replyForm(replyInThread)}
              </ThreadPost>
            </Thread>
          )}
        </FeedRow>
      ),
    };
  }

  // What was opened, even if the board has since moved it out of the list
  const openPost = posts.find((p) => p.id === openId);
  if (openPost) lastOpen.current = openPost;
  const page = phone && lastOpen.current ? renderPost(latest(lastOpen.current), true) : null;

  const postPage = page && (
    <PostPage
      open={openId !== null}
      onClose={() => setOpenId(null)}
      title={page.name}
      action={page.save && <SaveButton {...page.save} worded className="mr-2 text-[15px] after:-inset-x-2" />}
      reply={page.replyForm()}
      writing={writing}
      sent={sent}
    >
      <div className="mb-4 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">{page.meta}</div>
      <Thread still>{page.posts}</Thread>
    </PostPage>
  );

  return (
    <>
      {postPage}
      {rows.length > 0 && (
        <section aria-label="Activity" className={cn("feed-part", listClass)}>
          {rows.map((p, i) => (
            <React.Fragment key={p.id}>
              {i > 0 && <RowDivider />}
              {renderPost(p).row}
            </React.Fragment>
          ))}
        </section>
      )}
    </>
  );
}
