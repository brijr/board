import {
  CircleCheck,
  CircleDot,
  Folder,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Globe,
  House,
  Tag,
  type LucideIcon,
} from "lucide-react";
import { cn } from "cn";
import { siteParts } from "../../shared/previews";
import type { Post } from "../../shared/types";
import { linkWords, type LinkWords } from "../linkWords";
import { pictureFailed, usePreviews, type LinkIn } from "../previews";
import { postAction } from "./PostActions";

const PULLS: Record<string, LucideIcon> = { merged: GitMerge, closed: GitPullRequestClosed, draft: GitPullRequestDraft };
const ICONS: Record<LinkWords["kind"], LucideIcon> = {
  pull: GitPullRequest,
  issue: CircleDot,
  commit: GitCommitHorizontal,
  release: Tag,
  github: Folder,
  web: Globe,
  private: House,
};

function LinkIcon({ words, className }: { words: LinkWords; className?: string }) {
  const Icon = (words.kind === "pull" && PULLS[words.state ?? ""]) || (words.kind === "issue" && words.state === "closed" ? CircleCheck : ICONS[words.kind]);
  return <Icon aria-hidden="true" strokeWidth={1.75} className={cn("shrink-0", className)} />;
}

interface LinkProps {
  link: LinkIn;
  /** The update it is in. */
  post: Post;
  className?: string;
}

const wordsFor = ({ url, boardUrl, found }: LinkIn, post: Post) => linkWords(url, post, boardUrl, found);

/** What follows a site's name comes right after it, and other words after a space. */
const isAddress = (path: string) => path.startsWith("/");

/** Opens the link itself, not the post it is on. */
const opens = (url: string, { kind, place, path, title, about }: LinkWords) =>
  ({
    href: url,
    target: "_blank",
    rel: "noreferrer",
    "data-own": "",
    "data-link": "",
    "aria-label": `Open ${title && kind !== "web" ? about : `${place}${path && !isAddress(path) ? " " : ""}${path}`}${title ? `: ${title}` : ""}`,
  }) as const;

/**
 * The name of a site. Its end says whose it is, so without room for all of it "…" takes the place of its start,
 * and what somebody registered stays in one piece: "…github.com" is never the end of a longer one that would fit.
 */
function Site({ name }: { name: string }) {
  const [before, own] = siteParts(name);
  const pieces = before.flatMap((part) => `${part}.`.split(/(?<=-)/));
  return (
    // One line, with the whole name on it if it fits. If it doesn't it goes under, out of sight, and leaves the line to the short one
    <span className="inline-flex h-5 max-w-[min(100%,12.5rem)] flex-wrap overflow-hidden align-bottom whitespace-nowrap">
      <span aria-hidden="true" className="flex w-0 grow overflow-hidden select-none">
        …
        <span className="flex h-5 min-w-0 grow flex-row-reverse flex-wrap justify-end overflow-hidden">
          <span className="flex max-w-full justify-end overflow-hidden">
            <span className="shrink-0">{own.join(".")}</span>
          </span>
          {pieces.toReversed().map((piece, i) => (
            <span key={i}>{piece}</span>
          ))}
        </span>
      </span>
      <span data-whole="" className="grow-9999">
        {name}
      </span>
    </span>
  );
}

/** One quiet line about a link, beside what you can do with its post. It is there before anything is known about the link. */
export function LinkLine({ link, post, className }: LinkProps) {
  const words = wordsFor(link, post);
  const { kind, place, path, title, state } = words;
  return (
    <a {...opens(link.url, words)} className={cn(postAction, "after:-inset-x-1.5", className)}>
      <LinkIcon words={words} className="size-4" />
      {/* What a page says takes only the room that is left, and with next to none it goes under, out of sight */}
      <span className="flex h-5 min-w-0 flex-wrap overflow-hidden">
        {kind === "web" ? <Site name={place} /> : <span className="max-w-full truncate">{place}</span>}
        {(title || path) && <span className={cn("min-w-0 flex-[1_1_2rem] truncate", (title || !isAddress(path)) && "pl-1.5")}>{title ?? path}</span>}
      </span>
      {/* The icon says it too, so on a page made much larger the room goes to whose it is */}
      {state && <span className="shrink-0 pl-0.5 first-letter:uppercase max-[17rem]:hidden">{state}</span>}
    </a>
  );
}

/**
 * A link in a box of its own. Its picture is as small as an icon: whoever made it could have drawn anything,
 * and at that size nobody takes it for a part of the board.
 */
export function LinkCard({ link, post, className }: LinkProps) {
  const words = wordsFor(link, post);
  const { kind, place, path, title, about } = words;
  const image = link.pictured && link.found!.image;
  const what = title ?? (path || place);
  return (
    <a
      {...opens(link.url, words)}
      className={cn(
        "group/link pointer-events-auto relative flex items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] leading-5 transition-[background-color,scale] duration-(--duration-state) ease-(--easing-state) outline-none after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-border after:ring-inset hover:bg-(--row-hover) active:scale-[0.98] motion-reduce:active:scale-100 focus-visible:ring-3 focus-visible:ring-ring/50 sm:max-w-104",
        image && "pl-2",
        className
      )}
    >
      {image ? (
        <img
          src={`/api/images/${image.id}`}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => pictureFailed(image.id)}
          className="size-10 shrink-0 rounded-md bg-muted object-cover outline outline-border -outline-offset-1"
        />
      ) : (
        <LinkIcon words={words} className="size-[18px] text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-muted-foreground">{kind === "web" ? <Site name={about} /> : about}</span>
        {what !== about && <span className="block truncate text-foreground">{what}</span>}
      </span>
    </a>
  );
}

/** What an update links to, once it is open. */
export function PostLink({ post, className }: { post: Post; className?: string }) {
  const link = usePreviews()(post);
  return link && <LinkCard link={link} post={post} className={className} />;
}
