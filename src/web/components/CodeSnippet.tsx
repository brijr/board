import { CopyButton } from "./ui/copy-button";

/** Something to paste elsewhere, with a button that copies it. */
export function CodeSnippet({ title, code }: { title: string; code: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] text-muted-foreground">{title}</span>
        <CopyButton value={code} size="xs" aria-label={`Copy ${title}`}>
          Copy
        </CopyButton>
      </div>
      <div className="rounded-lg bg-muted/60 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
        {code}
      </div>
    </div>
  );
}
