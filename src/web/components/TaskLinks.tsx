import { ArrowUpRight, ChevronRight, GitPullRequest, Globe, MessageSquare, MessagesSquare, type LucideIcon } from "lucide-react";
import { cn } from "cn";
import { linkedPost, linkKind, linkName, linkPlace, type LinkKind } from "../../shared/links";
import type { PostLink } from "../../shared/types";
import { t3LinkProps } from "../utils";

const ICONS: Record<LinkKind, LucideIcon> = {
  web: Globe,
  pull: GitPullRequest,
  post: MessageSquare,
  thread: MessagesSquare,
};

/** A link's name, and where it leads when the name doesn't say. */
export function LinkWords({ link }: { link: PostLink }) {
  const place = linkPlace(link);
  const Icon = ICONS[linkKind(link.url)];
  return (
    <>
      <Icon aria-hidden="true" className="size-[18px] shrink-0 text-muted-foreground" strokeWidth={1.75} />
      {/* The name is cut short last */}
      <span className={cn("grid min-w-0 flex-1 items-baseline gap-x-2", place && "grid-cols-[minmax(0,max-content)_minmax(2.5rem,1fr)]")}>
        <span className="truncate">{linkName(link)}</span>
        {place && <span className="truncate text-[13px] text-muted-foreground">{place}</span>}
      </span>
    </>
  );
}

const rowClass =
  "flex min-h-11 w-full items-center gap-3 px-3 text-left text-[15px] leading-[21px] text-foreground outline-none transition-colors duration-(--duration-state) hover:bg-(--row-hover) active:bg-(--row-hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

export const linkListClass =
  "overflow-hidden rounded-xl border border-foreground/12 divide-y divide-border/70 dark:border-white/12";

/** What goes with a task, each a row to tap. A post opens inside Board, and the rest where they live. */
export function TaskLinks({ links, onPost }: { links: PostLink[]; onPost: (postId: string) => void }) {
  if (links.length === 0) return null;
  return (
    <ul aria-label="Links" className={linkListClass}>
      {links.map((link) => {
        const postId = linkedPost(link.url);
        return (
          <li key={link.url}>
            {postId ? (
              <button type="button" onClick={() => onPost(postId)} className={rowClass}>
                <LinkWords link={link} />
                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ) : (
              <a
                {...(linkKind(link.url) === "thread" ? t3LinkProps(link.url) : { href: link.url, target: "_blank", rel: "noreferrer" })}
                className={rowClass}
              >
                <LinkWords link={link} />
                <ArrowUpRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
