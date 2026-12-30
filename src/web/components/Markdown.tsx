import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, Copy } from "lucide-react";
import { cn } from "cn";
import { type Block, type Inline, type ListItem, readMarkdown, wordsOf } from "../../shared/markdown";
import { plainText } from "../../shared/plain";
import { type Column, columnOf, isShort, staysWhole } from "../columns";
import { useEdges } from "../hooks";
import { copyToClipboard, t3LinkProps } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Button } from "./ui/button";

export { plainText };

export function CopyTextButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  ariaLabel,
  className,
  variant = "ghost",
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  ariaLabel?: string;
  className?: string;
  variant?: "ghost" | "code";
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy(e: React.MouseEvent) {
    e.stopPropagation();
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  }

  const accessibleLabel = copied ? copiedLabel : (ariaLabel ?? label);

  const iconSize = variant === "code" ? "size-3" : "size-3.5";
  const swapContent = (
    <>
      <span
        aria-hidden="true"
        data-icon={variant === "ghost" ? "inline-start" : undefined}
        className={cn("relative inline-grid shrink-0 place-items-center", iconSize)}
      >
        <Copy
          className={cn(
            "col-start-1 row-start-1 transition-[scale,opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            iconSize,
            copied ? "scale-75 opacity-0 blur-[2px]" : "scale-100 opacity-100 blur-none"
          )}
        />
        <Check
          className={cn(
            "col-start-1 row-start-1 transition-[scale,opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            iconSize,
            copied ? "scale-100 opacity-100 blur-none" : "scale-75 opacity-0 blur-[2px]"
          )}
        />
      </span>
      <span className="inline-grid items-center justify-items-start">
        <span
          aria-hidden={copied || undefined}
          className={cn(
            "col-start-1 row-start-1 transition-[opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            copied ? "opacity-0 blur-[2px]" : "opacity-100 blur-none"
          )}
        >
          {label}
        </span>
        <span
          aria-hidden={!copied || undefined}
          className={cn(
            "col-start-1 row-start-1 transition-[opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            copied ? "opacity-100 blur-none" : "opacity-0 blur-[2px]"
          )}
        >
          {copiedLabel}
        </span>
      </span>
    </>
  );

  if (variant === "code") {
    return (
      <button
        type="button"
        aria-label={accessibleLabel}
        onClick={(e) => void handleCopy(e)}
        className={cn(
          "pointer-events-auto absolute top-1.5 right-1.5 inline-flex h-6 items-center gap-1 rounded-sm bg-background/85 px-1.5 text-[11px] font-medium text-foreground/75 ring-1 ring-border/70 backdrop-blur-xs transition-[scale,color,background-color] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-background hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-card/90 dark:hover:bg-card pointer-coarse:after:absolute pointer-coarse:after:-inset-2",
          copied && "text-foreground",
          className
        )}
      >
        {swapContent}
      </button>
    );
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={accessibleLabel}
      onClick={(e) => void handleCopy(e)}
      className={cn("pointer-events-auto text-muted-foreground", copied && "text-foreground", className)}
    >
      {swapContent}
    </Button>
  );
}

function CodeBlock({ code }: { code: string }) {
  return (
    <div className="relative">
      <pre className="subtle-scroll overflow-x-auto rounded-md bg-foreground/6 py-2 pr-18 pl-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
        {code}
      </pre>
      <CopyTextButton text={code} variant="code" ariaLabel="Copy code block" />
    </div>
  );
}

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  const props =
    href.startsWith("t3-thread://") || href.startsWith("t3code://")
      ? t3LinkProps(href)
      : { href, target: "_blank", rel: "noreferrer" };
  return (
    <a
      {...props}
      className="rounded-xs text-foreground underline decoration-foreground/30 underline-offset-3 transition-colors outline-none hover:decoration-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {children}
    </a>
  );
}

function renderInline(parts: Inline[]): React.ReactNode[] {
  return parts.map((part, i) => {
    if (typeof part === "string") return part;
    switch (part.kind) {
      case "break":
        return <br key={i} />;
      case "code":
        return (
          <code
            key={i}
            className="rounded-sm bg-foreground/6 px-1 py-px font-mono text-[0.92em] text-foreground box-decoration-clone"
          >
            {part.text}
          </code>
        );
      case "strong":
        return (
          <strong key={i} className="font-semibold text-foreground">
            {renderInline(part.inside)}
          </strong>
        );
      case "em":
        return <em key={i}>{renderInline(part.inside)}</em>;
      case "del":
        return (
          <del key={i} className="decoration-foreground/40">
            {renderInline(part.inside)}
          </del>
        );
      case "link":
        return (
          <ExternalLink key={i} href={part.href}>
            {renderInline(part.inside)}
          </ExternalLink>
        );
    }
  });
}

/** Its box, only to look at. */
function Tick({ checked }: { checked: boolean }) {
  return (
    <span role="img" aria-label={checked ? "Done" : "Not done"} className="flex h-[1lh] shrink-0 items-center">
      <svg viewBox="0 0 16 16" aria-hidden="true" className={cn("size-[0.95em]", !checked && "text-foreground/45")} fill="none" stroke="currentColor" strokeWidth="1.25">
        <rect x="1.25" y="1.25" width="13.5" height="13.5" rx="4" className={cn(checked && "opacity-35")} />
        {checked && <path d="M4.5 8.25L7 10.75L11.5 5.5" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />}
      </svg>
    </span>
  );
}

function List({ ordered, items }: { ordered: boolean; items: ListItem[] }) {
  // The text of 9. and 10. starts at the same place
  const digits = ordered ? items.reduce((most, it) => Math.max(most, String(it.number).length), 0) : 0;
  const rows = items.map((it, i) => (
    <li key={i} value={it.number ?? undefined} className={cn("flex gap-1.5", i > 0 && (it.gap ? "mt-[0.5em]" : "mt-[0.2em]"))}>
      {(ordered || it.checked === null) && (
        <span className="shrink-0 tabular-nums" style={digits > 1 ? { minWidth: `${digits + 0.5}ch` } : undefined}>
          {ordered ? `${it.number}.` : "•"}
        </span>
      )}
      {it.checked !== null && <Tick checked={it.checked} />}
      <div className="min-w-0 flex-1">
        <Blocks of={it.blocks} />
      </div>
    </li>
  ));
  // Safari takes a list without its own marks for no list, unless it is told
  return ordered ? <ol role="list">{rows}</ol> : <ul role="list">{rows}</ul>;
}

const aligned = { left: "text-left", center: "text-center", right: "text-right" };

/**
 * How narrow a column can get. A table that is too wide first gives its text more lines (`data-narrow`), then its
 * short words too (`data-tight`). Only then it scrolls (`data-roomy`): long text takes some of the room there is, but
 * the first two columns stay in view together, since an amount is nothing without what it is for.
 */
function columnClass({ longest, most, breaks }: Column, c: number): string {
  const long = longest > 48;
  if (most === "short" && !breaks) return cn(longest > 16 && "min-w-32 in-data-narrow:min-w-0 in-data-roomy:min-w-0");
  return cn(
    breaks && "wrap-anywhere",
    long ? "min-w-48" : "min-w-32",
    most === "long" ? "in-data-narrow:min-w-[min(10rem,45cqw)]" : "in-data-narrow:min-w-[min(6rem,32cqw)]",
    c === 0 && "in-data-roomy:min-w-[min(13rem,40cqw)]",
    c === 1 && (long ? "in-data-roomy:min-w-[min(18rem,45cqw)]" : "in-data-roomy:min-w-[min(13rem,45cqw)]"),
    c > 1 && (long ? "in-data-roomy:min-w-72" : "in-data-roomy:min-w-52")
  );
}

function cellClass(text: string, { most }: Column, c: number): string | false {
  if (staysWhole(text)) return "whitespace-nowrap";
  return most === "short" && isShort(text) && cn("whitespace-nowrap in-data-tight:whitespace-normal", c === 0 && "in-data-roomy:whitespace-normal");
}

/** One that can't be made to fit scrolls by itself. It fades out on the side where there is more, with a sign for it. */
function Table({ table }: { table: Extract<Block, { kind: "table" }> }) {
  const box = useRef<HTMLDivElement>(null);
  const { edges, measure } = useEdges(box);
  const { align, head, rows } = table;
  const { texts, columns } = useMemo(() => {
    const texts = rows.map((row) => row.map(wordsOf));
    return { texts, columns: align.map((_, c) => columnOf(texts.map((row) => row[c] ?? ""))) };
  }, [align, rows]);
  const scrolls = !edges.start || !edges.end;
  useLayoutEffect(() => {
    const el = box.current!;
    const fits = (...marks: string[]) => {
      for (const mark of ["narrow", "tight", "roomy"]) el.toggleAttribute(`data-${mark}`, marks.includes(mark));
      return el.scrollWidth <= el.clientWidth + 1;
    };
    const fit = () => {
      const { scrollLeft } = el;
      if (!fits() && !fits("narrow") && !fits("narrow", "tight")) fits("roomy");
      el.scrollLeft = scrollLeft;
      const top = el.querySelector("thead");
      if (top) el.parentElement!.style.setProperty("--head", `${top.offsetHeight}px`);
      measure();
    };
    fit();
    let frame = 0;
    // Not while the browser is still telling who changed size, since this changes it again
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [table, measure]);
  const cell = (c: number) => cn("px-2 py-1.5 first:pl-0 last:pr-0 in-data-tight:px-1.5 in-data-tight:first:pl-0 in-data-tight:last:pr-0", aligned[align[c] ?? "left"]);
  return (
    <div className="@container relative text-[0.9333em] leading-[1.45]">
      <div
        ref={box}
        onScroll={measure}
        {...(scrolls && { tabIndex: 0, role: "group", "aria-label": "Table, scrolls sideways" })}
        className={cn(
          "peer subtle-scroll overflow-x-auto overscroll-x-contain rounded-xs wrap-normal outline-none focus-visible:mask-none focus-visible:ring-3 focus-visible:ring-ring/50",
          scrolls &&
            "mask-[linear-gradient(to_right,transparent,#000_var(--fade-start),#000_calc(100%-var(--fade-end)-var(--sign)),transparent_calc(100%-var(--sign)))]"
        )}
        style={{ "--fade-start": edges.start ? "0px" : "2rem", "--fade-end": edges.end ? "0px" : "2rem", "--sign": edges.end ? "0px" : "0.75rem" } as React.CSSProperties}
      >
        <table className="min-w-full border-separate border-spacing-0 text-wrap tabular-nums [&>:first-child>:first-child>*]:border-t-0 [&>:first-child>:first-child>*]:pt-0 [&>:last-child>:last-child>*]:pb-0">
          {head.some((h) => h.length > 0) && (
            <thead>
              <tr>
                {head.map((h, c) => (
                  <th key={c} scope="col" className={cn(cell(c), "align-bottom font-medium text-muted-foreground")}>
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {row.map((d, c) => (
                  <td
                    key={c}
                    className={cn(cell(c), columnClass(columns[c]!, c), cellClass(texts[r]![c]!, columns[c]!, c), "border-t-(length:--border-hairline) align-top")}
                  >
                    {renderInline(d)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* What is cut off can be empty right there, and then there is nothing to fade */}
      {!edges.end && (
        <span
          data-more=""
          aria-hidden="true"
          className="pointer-events-none absolute top-0 -right-1 flex h-(--head) min-h-[calc(1.45em+0.375rem)] items-end pb-1.5 text-muted-foreground peer-focus-visible:hidden"
        >
          <ChevronRight className="h-[1.45em] w-3.5" />
        </span>
      )}
    </div>
  );
}

/** The room above a block. A heading keeps to what it is about. */
function above(block: Block, before: Block | undefined): string | false {
  if (!before) return false;
  if (before.kind === "heading") return block.kind === "table" ? "mt-[0.5em]" : "mt-[0.25em]";
  if (block.kind === "heading") return "mt-[1.25em]";
  if (block.kind === "rule" || before.kind === "rule" || before.kind === "table") return "mt-[1em]";
  if (block.kind === "table" || block.kind === "quote" || before.kind === "quote") return "mt-[0.75em]";
  if (block.kind === "code" || before.kind === "code") return "mt-1.5";
  if (block.gap || before.kind === "list") return "mt-[0.5em]";
  return block.kind === "list" && "mt-[0.2em]";
}

/** `top` is the highest level of heading in the text, which comes right under those of the page. */
function Blocks({ of, top = 1 }: { of: Block[]; top?: number }) {
  return of.map((block, i) => {
    const room = above(block, of[i - 1]);
    switch (block.kind) {
      case "text":
        return (
          <p key={i} className={cn(room)}>
            {renderInline(block.inside)}
          </p>
        );
      case "heading": {
        const depth = block.level - top;
        const Heading = (["h3", "h4", "h5"] as const)[depth] ?? "h6";
        return (
          // The page's own headings can't be selected on a phone, but this is part of what somebody wrote
          <Heading key={i} className={cn(room, "font-semibold text-foreground select-text", depth === 0 && "text-[1.0667em]")}>
            {renderInline(block.inside)}
          </Heading>
        );
      }
      case "code":
        return (
          <div key={i} className={cn(room)}>
            <CodeBlock code={block.text} />
          </div>
        );
      case "list":
        return (
          <div key={i} className={cn(room)}>
            <List ordered={block.ordered} items={block.items} />
          </div>
        );
      case "quote":
        return (
          <blockquote key={i} className={cn(room, "border-l-2 border-foreground/15 pl-3")}>
            <Blocks of={block.blocks} />
          </blockquote>
        );
      case "table":
        return (
          <div key={i} className={cn(room)}>
            <Table table={block} />
          </div>
        );
      case "rule":
        return <hr key={i} className={cn(room, "border-t-(length:--border-hairline)")} />;
    }
  });
}

/** What an agent or a person wrote. Made of our own elements, so none of it can become HTML. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => readMarkdown(text), [text]);
  const top = blocks.reduce((level, b) => (b.kind === "heading" ? Math.min(level, b.level) : level), 6);
  return (
    <div className={cn("wrap-anywhere", className)}>
      <Blocks of={blocks} top={top} />
    </div>
  );
}

interface ClampedMarkdownProps {
  text: string;
  /** Longer text that shows along with the rest. */
  details?: string | null;
  className?: string;
  /** What this is, for a screen reader hearing only "More". */
  label?: string;
  /** Whether the `o` key opens it. */
  hotkey?: boolean;
  /** Set when whatever this sits in opens and closes it, instead of its own button. */
  open?: boolean;
  /** How many lines show while it is closed; 0 for all of them. */
  lines?: number;
}

/** Clamps to three lines and offers the rest only when there is more to see. */
export function ClampedMarkdown({
  text,
  details,
  className,
  label,
  hotkey,
  open,
  lines = 3,
}: ClampedMarkdownProps) {
  const animateLayout = useAnimateLayout();
  const ref = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState(false);
  const expanded = open ?? opened;
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 4);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded]);

  // One line ends in an ellipsis, which a fade can't do
  if (lines === 1 && !expanded && open !== undefined) {
    return (
      <div className={className}>
        <p className="truncate">{plainText(text)}</p>
      </div>
    );
  }

  return (
    <div className={className}>
      <div ref={ref} style={expanded || !lines ? undefined : { maxHeight: `${lines}lh` }} className={cn(
          !expanded && lines > 0 && "overflow-hidden",
          !expanded &&
            overflows &&
            "mask-[linear-gradient(to_bottom,#000_calc(100%-1lh),transparent)]"
        )}>
        <Markdown text={text} />
      </div>
      {expanded && details && (
        <div
          className={cn(
            "mt-2",
            details.length > 320 &&
              "subtle-scroll max-h-64 overflow-y-auto overscroll-contain rounded-lg bg-background/70 px-3 py-2 ring-1 ring-border/60 dark:bg-card/70"
          )}
        >
          <Markdown text={details} className="text-[14px] leading-normal text-muted-foreground" />
        </div>
      )}
      {((open === undefined && (overflows || expanded || details)) || (expanded && details)) && (
        <div className="mt-0.5 flex items-center gap-2">
          {open === undefined && (overflows || expanded || details) && (
            <button
              type="button"
              aria-expanded={expanded}
              data-toggle={hotkey ? "" : undefined}
              onClick={() => animateLayout(() => setOpened((v) => !v))}
              className="relative rounded-sm text-[13px] font-medium text-foreground/80 transition-[color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3"
            >
              {expanded ? "Less" : "More"}
              {label && <span className="sr-only"> {label}</span>}
            </button>
          )}
          {expanded && details && (
            <CopyTextButton
              text={details}
              label="Copy details"
              ariaLabel={label ? `Copy details ${label}` : "Copy details"}
              className={cn(open !== undefined && "-ml-2")}
            />
          )}
        </div>
      )}
    </div>
  );
}
