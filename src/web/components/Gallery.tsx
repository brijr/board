import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import { Dialog, DialogContent, DialogOverlay, DialogTitle } from "./ui/dialog";
import { cn } from "cn";
import type { PostImage } from "../../shared/types";
import { haptic } from "../haptics";
import { useCover } from "../tabs";
import { type Zoom, ZOOM_EASING, watchZoom } from "../zooming";

const src = (image: PostImage) => `/api/images/${image.id}`;

/** A picture that didn't come leaves its frame empty, and is asked for again until it does. */
const untilItLoads = {
  onLoad: ({ currentTarget: img }: React.SyntheticEvent<HTMLImageElement>) => {
    img.style.removeProperty("visibility");
    delete img.dataset.tries;
  },
  onError: ({ currentTarget: img }: React.SyntheticEvent<HTMLImageElement>) => {
    const tries = Number(img.dataset.tries ?? 0);
    img.dataset.tries = String(tries + 1);
    img.style.visibility = "hidden";
    setTimeout(() => img.isConnected && (img.src = img.src), Math.min(30_000, 2_000 * 2 ** tries));
  },
};

// Screenshots are often far taller or wider than a card; past these they are cropped, from the top
const fit = (image: PostImage, min: number, max: number) =>
  Math.min(max, Math.max(min, image.width / image.height));

const frame =
  "relative block shrink-0 overflow-hidden rounded-lg bg-muted outline-none transition-transform duration-(--duration-state) ease-(--easing-state) active:scale-[0.98] focus-visible:ring-3 focus-visible:ring-ring/50 " +
  // A hairline inside the edge, so a white screenshot doesn't melt into a white card
  "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-border after:ring-inset";

const ZOOM_MS = 340;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The keyframe that makes a full picture look like its thumbnail, crop, corners and all. */
function asThumb(rest: DOMRect, thumb: DOMRect, image: PostImage): Keyframe {
  // The thumbnail covers its frame, held to the top
  const scale = Math.max(thumb.width / image.width, thumb.height / image.height) * (image.width / rest.width);
  const overX = Math.max(0, rest.width - thumb.width / scale) / 2;
  const overY = Math.max(0, rest.height - thumb.height / scale);
  const x = thumb.left - overX * scale - rest.left;
  const y = thumb.top - rest.top;
  return {
    transform: `translate(${x}px, ${y}px) scale(${scale})`,
    clipPath: `inset(0px ${overX}px ${overY}px ${overX}px round ${10 / scale}px)`,
  };
}

const FULL: Keyframe = { transform: "translate(0px, 0px) scale(1)", clipPath: "inset(0px 0px 0px 0px round 6px)" };

/** Decodes a picture in full before you zoom in on it, which would hold that up. */
const decodeWhole = (img?: HTMLImageElement) => void img?.decode().then(() => (img.decoding = "sync"), () => {});

/** What the arrow keys show more of. */
const ARROWS: Record<string, [x: number, y: number]> = {
  ArrowLeft: [1, 0],
  ArrowRight: [-1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};
const ARROW_STEP = 80;
const KEY_ZOOM = 1.5;

const inView = (r: DOMRect) =>
  r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;

/**
 * Pictures on a post. One shows at its own shape; several sit in a row you swipe through, like a
 * thread. Tapping one opens them full screen.
 */
export function Gallery({
  images,
  className,
  bleed,
  compact = false,
}: {
  images: PostImage[];
  className?: string;
  /** Classes that let a row of several run out to the card's edges, e.g. `-mx-4 px-4 scroll-px-4`. */
  bleed?: string;
  /** Smaller, for a post in a list. */
  compact?: boolean;
}) {
  const [viewing, setViewing] = useState<number | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const frames = useRef<Array<HTMLButtonElement | null>>([]);
  const [edges, setEdges] = useState({ start: true, end: true });

  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    setEdges({ start: el.scrollLeft < 4, end: el.scrollLeft + el.clientWidth > el.scrollWidth - 4 });
  }, []);
  useLayoutEffect(measure, [measure, images.length]);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  if (images.length === 0) return null;
  const open = (i: number) => (e: React.MouseEvent) => {
    e.stopPropagation();
    setViewing(i);
  };
  const page = (dir: 1 | -1) => {
    const el = strip.current;
    if (!el) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: reduced ? "instant" : "smooth" });
  };

  const lone = images.length === 1 ? images[0]! : null;

  return (
    <div
      data-gallery=""
      // Inside an opened card, a tap elsewhere closes it; a tap here never does
      className={cn("group/gallery pointer-events-auto relative", className)}
    >
      {lone ? (
        <button
          type="button"
          ref={(el) => void (frames.current[0] = el)}
          aria-label="Open image"
          onClick={open(0)}
          className={frame}
          style={{
            aspectRatio: fit(lone, 0.6, 2.4),
            width: `min(100%, ${Math.round(Math.min(lone.width, (compact ? 200 : 360) * fit(lone, 0.6, 2.4)))}px)`,
          }}
        >
          <img
            {...untilItLoads}
            src={src(lone)}
            alt=""
            width={lone.width}
            height={lone.height}
            loading="lazy"
            decoding="async"
            className="size-full object-cover object-top"
          />
        </button>
      ) : (
        <>
          <div
            ref={strip}
            onScroll={measure}
            // In a list, a tap beside the pictures is a tap on the post
            onClick={(e) => {
              if (!compact || e.target !== e.currentTarget) return;
              e.currentTarget.closest("[data-motion]")?.querySelector<HTMLElement>("[data-toggle]")?.click();
            }}
            className={cn(
              "flex gap-2 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              bleed
            )}
          >
            {images.map((image, i) => (
              <button
                key={image.id}
                ref={(el) => void (frames.current[i] = el)}
                type="button"
                aria-label={`Open image ${i + 1} of ${images.length}`}
                onClick={open(i)}
                className={cn(frame, compact ? "h-36 sm:h-40" : "h-44 sm:h-60")}
                style={{ aspectRatio: fit(image, 0.56, 1.8) }}
              >
                <img
                  {...untilItLoads}
                  src={src(image)}
                  alt=""
                  width={image.width}
                  height={image.height}
                  loading="lazy"
                  decoding="async"
                  className="size-full object-cover object-top"
                />
              </button>
            ))}
          </div>
          {/* Phones swipe; a mouse gets arrows */}
          {(["start", "end"] as const).map((side) =>
            edges[side] ? null : (
              <button
                key={side}
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                onClick={(e) => {
                  e.stopPropagation();
                  page(side === "start" ? -1 : 1);
                }}
                className={cn(
                  "absolute top-1/2 hidden size-8 -translate-y-1/2 items-center justify-center rounded-full bg-background/90 text-foreground opacity-0 ring-1 ring-border backdrop-blur-sm transition-[scale,opacity] duration-(--duration-state) ease-(--easing-state) active:scale-[0.95] group-hover/gallery:opacity-100 pointer-fine:flex",
                  side === "start" ? "left-2" : "right-2"
                )}
              >
                {side === "start" ? <ChevronLeft className="size-4" /> : <ChevronRight className="size-4" />}
              </button>
            )
          )}
        </>
      )}
      <Viewer images={images} start={viewing} frames={frames} onClose={() => setViewing(null)} />
    </div>
  );
}

/** The pictures full screen: swipe or use the arrow keys between them, and zoom in to read them. */
function Viewer({
  images,
  start,
  frames,
  onClose,
}: {
  images: PostImage[];
  start: number | null;
  /** The thumbnails, which the pictures grow out of and shrink back into. */
  frames: React.RefObject<Array<HTMLButtonElement | null>>;
  onClose: () => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const [dragY, setDragY] = useState(0);
  const drag = useRef({ active: false, locked: false, startX: 0, startY: 0, lastY: 0, lockTime: 0 });

  const safe = useRef<HTMLDivElement>(null);
  const zoom = useRef<Zoom | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [said, setSaid] = useState("");

  const [closing, setClosing] = useState(false);
  const hiddenThumb = useRef<HTMLElement | null>(null);
  // While its picture is up, the place it came from is empty
  const hideThumb = (el: HTMLElement | null) => {
    if (hiddenThumb.current) hiddenThumb.current.style.visibility = "";
    hiddenThumb.current = el;
    if (el) el.style.visibility = "hidden";
  };
  useEffect(() => () => hideThumb(null), []);

  // Open on the one that was tapped, without sliding there
  const placed = useCallback(
    (el: HTMLDivElement | null) => {
      track.current = el;
      if (!el || start === null) return;
      el.scrollLeft = start * el.clientWidth;
      setAt(start);
      setClosing(false);
      setZoomed(false);
      setSaid("");
      const watched = watchZoom(el, {
        safe: safe.current!,
        onTake: () => {
          drag.current.active = false;
          setDragY(0);
        },
        onChange: setZoomed,
        onRest: (scale) => setSaid(scale > 1 ? `Zoomed in ${Number(scale.toFixed(1))} times` : "Zoomed out"),
      });
      zoom.current = watched;
      const thumb = frames.current[start];
      const img = el.querySelectorAll("img")[start];
      decodeWhole(img);
      const from = thumb?.getBoundingClientRect();
      const rest = img?.getBoundingClientRect();
      if (thumb && img && from && rest && rest.width > 0 && inView(from) && !reducedMotion()) {
        hideThumb(thumb);
        img.animate([asThumb(rest, from, images[start]!), FULL], { duration: ZOOM_MS, easing: ZOOM_EASING });
      }
      return () => {
        watched.stop();
        zoom.current = track.current = null;
      };
    },
    // The pictures of a post don't change while one is open
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [start]
  );

  useCover(start !== null && !closing);

  /** Shrinks the picture back to its thumbnail from wherever it was let go. */
  const close = () => {
    if (closing) return;
    const el = track.current;
    const img = el?.querySelectorAll("img")[at];
    const thumb = frames.current[at];
    const done = () => {
      hideThumb(null);
      onClose();
    };
    if (!el || !img || !thumb || reducedMotion()) return done();
    const now = img.getBoundingClientRect();
    zoom.current?.stop();
    img.getAnimations().forEach((a) => a.cancel());
    // The strip follows along to the picture you swiped to
    const strip = thumb.parentElement;
    if (images.length > 1 && strip) {
      strip.scrollLeft = thumb.offsetLeft - (strip.clientWidth - thumb.offsetWidth) / 2;
    }
    const to = thumb.getBoundingClientRect();
    if (!inView(to)) return done();
    el.style.transition = "none";
    el.style.transform = "none";
    // As large as it was drawn when you had zoomed in, so it stays sharp on its way
    img.style.transform = "none";
    const rest = img.getBoundingClientRect();
    hideThumb(thumb);
    setClosing(true);
    const from: Keyframe = {
      transform: `translate(${now.left - rest.left}px, ${now.top - rest.top}px) scale(${now.width / rest.width})`,
      clipPath: FULL.clipPath as string,
    };
    img
      .animate([from, asThumb(rest, to, images[at]!)], { duration: 280, easing: ZOOM_EASING, fill: "forwards" })
      .finished.then(done, done);
  };

  const go = (i: number, instant = false) => {
    const el = track.current;
    if (!el) return;
    const next = Math.max(0, Math.min(images.length - 1, i));
    zoom.current?.reset();
    const reduced = instant || matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ left: next * el.clientWidth, behavior: reduced ? "instant" : "smooth" });
  };

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1 || zoom.current?.on) return;
    const t = e.touches[0]!;
    drag.current = { active: true, locked: false, startX: t.clientX, startY: t.clientY, lastY: 0, lockTime: 0 };
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const st = drag.current;
    if (!st.active) return;
    if (e.touches.length !== 1) {
      st.active = false;
      st.locked = false;
      st.lastY = 0;
      setDragY(0);
      return;
    }
    const t = e.touches[0]!;
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;
    if (!st.locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (dy <= 0 || dy < Math.abs(dx) * 1.4) {
        st.active = false;
        return;
      }
      st.locked = true;
      st.lockTime = performance.now();
    }
    const nextY = dy >= 0 ? dy : -Math.min(18, Math.sqrt(-dy) * 2.2);
    st.lastY = nextY;
    setDragY(nextY);
  };

  const finishDrag = () => {
    const st = drag.current;
    if (!st.active) return;
    const elapsed = Math.max(1, performance.now() - st.lockTime);
    const velocity = st.locked ? st.lastY / elapsed : 0;
    const shouldClose = st.locked && (st.lastY >= 90 || (st.lastY >= 32 && velocity > 0.11));
    st.active = false;
    st.locked = false;
    st.lastY = 0;
    if (shouldClose) {
      haptic("light");
      close();
    }
    setDragY(0);
  };

  const many = images.length > 1;
  const control = cn(
    "flex size-10 items-center justify-center rounded-full bg-white/10 text-white outline-none backdrop-blur-sm transition-[scale,background-color,opacity] duration-(--duration-state) ease-(--easing-state) hover:bg-white/20 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-white/50",
    // Over the picture, which is often white
    zoomed && "bg-black/55 hover:bg-black/70"
  );
  const backdropOpacity = dragY > 0 ? Math.max(0.25, 1 - dragY / 320) : 1;

  return (
    <Dialog open={start !== null} onOpenChange={(next) => !next && close()}>
      <DialogContent
        showCloseButton={false}
        mobileSheet={false}
        overlay={
          <DialogOverlay
            className={cn("bg-black/95", closing && "opacity-0 duration-[240ms]")}
            style={dragY > 0 && !closing ? { opacity: backdropOpacity, transition: "none" } : undefined}
          />
        }
        onKeyDown={(e) => {
          const arrow = ARROWS[e.key];
          if (arrow && zoom.current?.on) {
            e.preventDefault();
            zoom.current.move(arrow[0] * ARROW_STEP, arrow[1] * ARROW_STEP);
          } else if (arrow?.[0]) {
            e.preventDefault();
            go(at - arrow[0], true);
          } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            // With one of those they are the browser's own
            if (e.key === "+" || e.key === "=") zoom.current?.by(KEY_ZOOM);
            else if (e.key === "-") zoom.current?.by(1 / KEY_ZOOM);
            else if (e.key === "0") zoom.current?.reset();
          }
        }}
        className="touch-pan-x top-0 left-0 block size-full max-h-none max-w-none translate-x-0 translate-y-0 overflow-hidden rounded-none bg-transparent p-0 text-white shadow-none sm:max-w-none data-starting-style:scale-100 data-starting-style:opacity-100 data-ending-style:scale-100"
      >
        <div
          ref={safe}
          aria-hidden="true"
          className="invisible absolute pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
        />
        <DialogTitle className="sr-only">{many ? `Image ${at + 1} of ${images.length}` : "Image"}</DialogTitle>
        <div
          ref={placed}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={finishDrag}
          onTouchCancel={finishDrag}
          onScroll={(e) => {
            const el = e.currentTarget;
            const now = Math.round(el.scrollLeft / el.clientWidth);
            if (now === at || zoom.current?.on) return;
            setAt(now);
            decodeWhole(el.querySelectorAll("img")[now]);
          }}
          style={
            closing
              ? { transform: "none", transition: "none" }
              : dragY !== 0
              ? {
                  transform: `translate3d(0, ${dragY}px, 0) scale(${dragY > 0 ? Math.max(0.88, 1 - dragY / 1200) : 1})`,
                }
              : undefined
          }
          className={cn(
            "flex size-full snap-x snap-mandatory overflow-x-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            zoomed ? "cursor-grab touch-none data-fits:cursor-zoom-out data-moving:cursor-grabbing" : "touch-pan-x",
            dragY === 0 && !closing && "transition-transform duration-(--duration-overlay) ease-(--easing-enter) motion-reduce:transition-none"
          )}
        >
          {images.map((image, i) => (
            <div
              key={image.id}
              // A tap beside the picture closes it
              onClick={(e) => e.target === e.currentTarget && !zoom.current?.moved && close()}
              className="flex size-full shrink-0 snap-center items-center justify-center overflow-clip pt-16 pr-[max(0.5rem,env(safe-area-inset-right))] pb-[max(4rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))] sm:px-16"
            >
              <img
                src={src(image)}
                alt={many ? `Image ${i + 1} of ${images.length}` : "Image"}
                width={image.width}
                height={image.height}
                decoding="async"
                className={cn(
                  "max-h-full w-auto max-w-full origin-top-left rounded-md object-contain -outline-offset-1 outline-1 outline-white/12",
                  !zoomed && "cursor-zoom-in"
                )}
              />
            </div>
          ))}
        </div>
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between p-3 pt-[max(0.75rem,env(safe-area-inset-top))] transition-opacity duration-(--duration-state) starting:opacity-0",
            closing && "opacity-0"
          )}
        >
          <span
            className={cn(
              "pl-2 text-[15px] tabular-nums text-white/80 transition-opacity duration-(--duration-state)",
              zoomed && "opacity-0"
            )}
          >
            {many && `${at + 1} / ${images.length}`}
          </span>
          <div className="pointer-events-auto flex flex-row-reverse items-center gap-2">
            <button type="button" aria-label="Close" onClick={close} className={control}>
              <XIcon className="size-5" />
            </button>
            {/* For a screen reader, and for a keyboard, which sees it once it gets there */}
            <button
              type="button"
              aria-keyshortcuts="Plus - 0"
              onClick={() => zoom.current?.toggle()}
              className={cn(control, "sr-only text-[15px] focus-visible:not-sr-only focus-visible:h-10 focus-visible:px-4")}
            >
              {zoomed ? "Zoom out" : "Zoom in"}
            </button>
          </div>
        </div>
        <span role="status" className="sr-only">
          {said}
        </span>
        {many && !closing && (
          <>
            <button
              type="button"
              aria-label="Previous image"
              disabled={at === 0}
              onClick={() => go(at - 1)}
              className={cn(control, "absolute top-1/2 left-3 hidden -translate-y-1/2 disabled:opacity-0 pointer-fine:flex")}
            >
              <ChevronLeft className="size-5" />
            </button>
            <button
              type="button"
              aria-label="Next image"
              disabled={at === images.length - 1}
              onClick={() => go(at + 1)}
              className={cn(control, "absolute top-1/2 right-3 hidden -translate-y-1/2 disabled:opacity-0 pointer-fine:flex")}
            >
              <ChevronRight className="size-5" />
            </button>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
