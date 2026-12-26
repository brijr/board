import { Drawer, DrawerBackdrop, DrawerContent, DrawerTitle } from "@ui-sdk/react/drawer";
import { ReplyForm } from "./ReplyForm";

/** What shows at the bottom of the screen goes above it while it is open. */
function makeRoom(el: HTMLElement | null) {
  if (!el) return;
  const root = document.documentElement;
  const observer = new ResizeObserver(() => root.style.setProperty("--board-composer", `${el.offsetHeight}px`));
  observer.observe(el);
  return () => {
    observer.disconnect();
    root.style.removeProperty("--board-composer");
  };
}

/**
 * Lets a long draft scroll once it has arrived. iOS scrolls a box to its caret as the keyboard comes up,
 * and while that is still off the screen it goes too far and leaves the box looking empty.
 */
function settled(open: boolean) {
  const sheet = document.querySelector("[data-reply-sheet]");
  sheet?.toggleAttribute("data-settled", open);
  const box = open && sheet?.querySelector("textarea");
  if (box) box.scrollTop = box.scrollHeight;
}

interface ReplySheetProps {
  open: boolean;
  /** However it goes, what you wrote is kept. Focus is yours to give back. */
  onClose: (byKey: boolean) => void;
  /** Who asks, as its card has it. */
  name: string;
  question: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSend: (byKey: boolean) => void;
}

/** Writes an answer right over a phone's keyboard, with the question in sight. The card it is for stays as it is behind it. */
export function ReplySheet({ open, onClose, name, question, label, value, onChange, onSend }: ReplySheetProps) {
  return (
    // The one that scrolls by itself is moved by iOS as its keyboard comes up
    <Drawer
      side="bottom"
      driver="pointer"
      open={open}
      onOpenChange={(next, { reason }) => !next && onClose(reason === "escape-key")}
      onOpenChangeComplete={settled}
    >
      <DrawerBackdrop className="fixed inset-0 bg-black/25 dark:bg-black/60" />
      <DrawerContent
        data-reply-sheet=""
        initialFocus="[data-reply-sheet] [data-reply]"
        finalFocus="none"
        // A tap beside the box would put the keyboard away
        onMouseDown={(e) => !(e.target as Element).closest("textarea") && e.preventDefault()}
        // It goes on behind the keyboard, which shows what is under it
        className="relative w-full rounded-t-2xl bg-popover text-popover-foreground shadow-(--elevation-overlay) outline-none after:absolute after:inset-x-0 after:top-full after:h-dvh after:bg-popover"
      >
        <div ref={makeRoom} className="mx-auto max-w-[680px] pt-3 pr-[max(0.75rem,env(safe-area-inset-right))] pl-[max(0.75rem,env(safe-area-inset-left))]">
          <div className="mb-2.5 px-1 text-[15px] leading-[21px] select-none short:mb-2 short:flex short:gap-1.5">
            <DrawerTitle className="truncate font-semibold short:max-w-1/3 short:shrink-0">
              <span className="sr-only">Reply to </span>
              {name}
            </DrawerTitle>
            <p className="line-clamp-3 min-w-0 text-muted-foreground wrap-anywhere short:line-clamp-1">{question}</p>
          </div>
          <ReplyForm large label={label} placeholder="Reply…" value={value} onChange={onChange} onSend={onSend} />
        </div>
      </DrawerContent>
    </Drawer>
  );
}
