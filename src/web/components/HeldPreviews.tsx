import { confirmBrowser } from "../device";
import { Button } from "./ui/button";

/** Why links to GitHub have no title here, and what to do about it. Not in line with the posts, or it looks like part of one. */
export function HeldPreviews() {
  return (
    <div data-motion="held-previews" className="mb-3 flex items-center justify-between gap-3 rounded-xl bg-muted/60 py-2 pr-2 pl-3">
      <p className="text-[13px] leading-5 text-pretty text-muted-foreground">Links to GitHub show their titles once you confirm this browser.</p>
      <Button size="sm" variant="outline" className="shrink-0" onClick={() => void confirmBrowser()}>
        Confirm
      </Button>
    </div>
  );
}
