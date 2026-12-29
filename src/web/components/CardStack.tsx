import React, { useEffect, useLayoutEffect, useRef } from "react";
import { cn } from "cn";
import type { Card } from "../cards";
import { haptic } from "../haptics";
import { dismisses, mayPull, middleInSight, pullOf, resist } from "../pull";
import { FADE_EASING } from "./BoardMotion";
import { PullLabel } from "./PullLabel";

/** How the next card gets to the top: moved on to or back to, brought there, up from under one that left, or at once. */
export type Move = 1 | -1 | "show" | "leave" | "still";

interface CardStackProps {
  top: Card;
  /** The next one first, and after the last the ones you moved past. */
  under: Card[];
  /** What the next change of the top card is. Goes back to "leave", as nobody announces that. */
  move: React.RefObject<Move>;
  onTurn: () => void;
  /** Missing when there is nothing to dismiss about the top card. */
  onDismiss?: () => void;
  onSpread: () => void;
  /** `up` is whether it is the top one. */
  children: (item: Card, up: boolean) => React.ReactNode;
}

/** Cards rendered under the top one: two edges, and a third to take the place of the second. */
const UNDER = 3;
/** How quick the cards settle, per second. All but there in a quarter of one. */
const SPRING = 24;
/** Part of the way over at which letting go turns the card. */
const TURN_AT = 0.35;
/** How much further it counts as for the speed it has, in seconds. */
const CARRY = 0.1;
/** Faster than this it turns from anywhere, in cards per second. */
const FLICK = 2;
const LEAVE_MS = 200;
const RISE = 20;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Something on its way to 0, and how fast. */
interface Spring {
  x: number;
  v: number;
}

function advance(s: Spring, dt: number) {
  const push = s.v + SPRING * s.x;
  const decay = Math.exp(-SPRING * dt);
  const x = (s.x + push * dt) * decay;
  const there = Math.abs(x) < 0.002 || x * s.x < 0;
  Object.assign(s, there ? { x: 0, v: 0 } : { x, v: (s.v - SPRING * push * dt) * decay });
}

/** Takes a card out of play, to be seen on its way out and no more. */
function asGhost(card: HTMLElement, stack: HTMLElement): HTMLElement {
  for (const el of [card, ...card.querySelectorAll<HTMLElement>("*")]) {
    for (const name of ["id", "data-nav-item", "data-choice", "data-reply", "data-done"]) el.removeAttribute(name);
  }
  card.inert = true;
  card.setAttribute("aria-hidden", "true");
  card.dataset.ghost = "";
  Object.assign(card.style, { position: "absolute", inset: "0 0 auto", zIndex: "20", pointerEvents: "none" });
  card.style.setProperty("--stack-grow", "0px");
  stack.append(card);
  return card;
}

/** Leaves a card that is done fading for a moment as it lifts off, or as it goes on to the side it was pulled to. */
function sendOff(card: HTMLElement, stack: HTMLElement, aside: number | null) {
  const from = Number(card.style.opacity || 1);
  asGhost(card, stack);
  const to = reducedMotion() ? {} : { transform: aside === null ? `translateY(-${RISE}px)` : `translateX(${aside}px)` };
  // On a phone it leaves the screen
  const opacity = aside === null || aside < innerWidth * 0.9 || reducedMotion() ? 0 : from;
  card
    .animate([{ opacity: from }, { opacity, ...to }], { duration: LEAVE_MS, easing: FADE_EASING, fill: "forwards" })
    .finished.finally(() => card.remove());
}

/** Only this gets to see the cards as they were right before React changes them. */
class BeforeTurn extends React.Component<{ top: string; look: (top: string) => void }> {
  override getSnapshotBeforeUpdate(prev: { top: string }) {
    if (prev.top !== this.props.top) this.props.look(prev.top);
    return null;
  }
  override componentDidUpdate() {}
  override render() {
    return null;
  }
}

/**
 * The cards on top of each other. Swiping one to the left looks at the next and answers nothing. A long
 * pull to the right dismisses it.
 */
export function CardStack({ top, under, move, onTurn, onDismiss, onSpread, children }: CardStackProps) {
  const root = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const els = useRef(new Map<string, HTMLDivElement>());
  const last = useRef<{ id: string; el: HTMLElement } | null>(null);
  /** Where a finger has the top card, in cards: 1 is all the way to the left, with the next one in its place. */
  const at = useRef<Spring>({ x: 0, v: 0 });
  /** How far the cards still have to go after a change: from -1 to move up, or from 1 to move down. */
  const coming = useRef<Spring>({ x: 0, v: 0 });
  const frame = useRef(0);
  /** A card lifts off, or drops back in from above. Moving on and back goes sideways. */
  const lifting = useRef<"off" | "back" | null>(null);
  /** Copies of the cards you just moved past, on their way out. The last one is the latest. */
  const gone = useRef<HTMLElement[]>([]);
  const copy = useRef<HTMLElement | null>(null);
  /** How far a card goes to be out of the way. */
  const way = useRef({ by: 1, width: 1, fades: false });
  const swipedAt = useRef(-Infinity);
  const held = useRef(false);
  const letGo = useRef<(() => void) | null>(null);

  const cards = [top, ...under.slice(0, UNDER)];
  // In an order that stays, or going round would move them in the page. Which is on top is up to place()
  const inPage = cards.map((item, i) => ({ item, i })).sort((a, b) => (a.item.id < b.item.id ? -1 : 1));
  const latest = useRef({ cards, onTurn, onDismiss });
  latest.current = { cards, onTurn, onDismiss };

  /** Off a phone's screen, or its own width and fading where there is room beside it. */
  function measure() {
    const { left, right, width } = root.current!.getBoundingClientRect();
    way.current = left > 40 ? { by: width, width, fades: true } : { by: right + 8, width, fades: false };
  }

  /** How a card looks that is on its way out to the left, or in from there. */
  function besides(style: CSSStyleDeclaration, over: number, aside = 0) {
    const { by, fades } = way.current;
    const x = aside - over * by;
    style.transform = x ? `translateX(${x}px)` : "";
    style.opacity = fades && over > 0.5 ? String(2 - 2 * over) : "";
    style.display = over >= 1 ? "none" : "";
  }

  function place() {
    const { cards, onDismiss } = latest.current;
    const on = coming.current.x + Math.max(0, at.current.x);
    const aside = Math.max(0, -at.current.x) * way.current.by;
    cards.forEach((card, i) => {
      const el = els.current.get(card.id);
      if (!el) return;
      const over = Math.max(0, on - i);
      const depth = Math.max(0, i - on);
      const { style } = el;
      if (lifting.current === "back" && over > 0) {
        Object.assign(style, { transform: `translateY(${-RISE * over}px)`, opacity: String(1 - over), display: "" });
      } else besides(style, over, i === 0 ? aside : 0);
      style.zIndex = String(i === 0 ? 10 : 9 - i);
      style.visibility = depth >= UNDER ? "hidden" : "";
      const [surface, body] = el.children as unknown as [HTMLElement, HTMLElement | undefined];
      surface.style.setProperty("--depth", String(Math.min(depth, 2)));
      if (!body) return;
      body.style.setProperty("--depth", String(depth));
      body.style.visibility = depth >= 1 ? "hidden" : "";
      // Shows as soon as the one over it moves aside, but waits for one that fades as it lifts off
      const shown = Math.max(0, 1 - depth);
      body.style.opacity = shown < 1 ? String(lifting.current ? shown ** 3 : Math.min(1, shown * 8)) : "";
    });
    gone.current = gone.current.filter((el, i, all) => {
      const over = all.length - i + on;
      if (over >= 1) el.remove();
      else besides(el.style, over);
      return over < 1;
    });
    label.current!.hidden = !(aside > 0 && onDismiss);
  }

  /** Brings the cards to rest from wherever they are, at the speed they have. One you hold stays with your finger. */
  function settle() {
    cancelAnimationFrame(frame.current);
    // Gone from under a finger
    if (!root.current) return;
    measure();
    let before: number | null = null;
    const step = (now: number) => {
      const dt = before === null ? 0.008 : (now - before) / 1000;
      before = now;
      const still = reducedMotion() || document.hidden;
      for (const s of held.current ? [coming.current] : [coming.current, at.current]) {
        if (still) s.x = s.v = 0;
        else advance(s, dt);
      }
      if (coming.current.x === 0) lifting.current = null;
      place();
      if (coming.current.x !== 0 || (!held.current && at.current.x !== 0)) frame.current = requestAnimationFrame(step);
    };
    if (reducedMotion() || document.hidden) return step(0);
    place();
    frame.current = requestAnimationFrame(step);
  }

  const setReady = (ready: boolean) => void label.current?.toggleAttribute("data-ready", ready);

  useLayoutEffect(() => {
    const was = last.current;
    const how = move.current;
    move.current = "leave";
    const el = els.current.get(top.id)!;
    last.current = { id: top.id, el };
    const left = copy.current;
    copy.current = null;
    if (!was || was.id === top.id) return place();

    // A finger still down held on to the card that was there
    if (typeof how !== "number") letGo.current?.();
    setReady(false);
    const wasFlung = "flung" in root.current!.dataset;
    delete root.current!.dataset.flung;
    // The same picture, seen from the card that is on top now
    const on = coming.current.x + Math.max(0, at.current.x);
    const speed = at.current.x > 0 ? at.current.v : 0;
    at.current = { x: 0, v: 0 };
    if (how === "still") {
      coming.current = { x: 0, v: 0 };
      lifting.current = null;
      return settle();
    }
    coming.current = { x: on + (how === -1 || how === "show" ? 1 : -1), v: speed };
    lifting.current = how === "show" ? "back" : how === "leave" && !wasFlung ? "off" : null;
    if (how === 1 && left) gone.current.push(asGhost(left, root.current!));
    if (how === "leave" && !was.el.isConnected) sendOff(was.el, root.current!, wasFlung ? way.current.by : null);
    if (how === "show" && reducedMotion()) el.animate([{ opacity: 0 }, { opacity: 1 }], LEAVE_MS);
    settle();
  });
  useEffect(() => () => (cancelAnimationFrame(frame.current), letGo.current?.()), []);
  useEffect(() => {
    addEventListener("resize", place);
    return () => removeEventListener("resize", place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onTouchStart = (e: React.TouchEvent) => {
    letGo.current?.();
    swipedAt.current = -Infinity;
    if (!mayPull(e)) return;
    const target = e.target as HTMLElement;
    const { clientX: startX, clientY: startY } = e.touches[0]!;
    let from: { x: number; at: number } | null = null;
    let trail: Array<{ x: number; t: number }> = [];
    let ready = false;

    const onMove = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return stop();
      const { clientX: x, clientY: y } = ev.touches[0]!;
      if (!from) {
        const pull = pullOf(x - startX, y - startY);
        if (!pull) return;
        if (pull === "other") return stop();
        // From here it follows the finger, also if it was still moving
        measure();
        label.current!.style.top = `${middleInSight(root.current!.getBoundingClientRect())}px`;
        held.current = true;
        at.current.v = 0;
        from = { x, at: at.current.x };
      }
      trail = [...trail.filter((p) => ev.timeStamp - p.t < 80), { x, t: ev.timeStamp }];
      const { cards, onDismiss } = latest.current;
      const { by, width } = way.current;
      const pull = from.at - (x - from.x) / by;
      const free = pull > 0 ? cards.length > 1 : Boolean(onDismiss);
      at.current.x = free ? Math.max(-1, Math.min(1, pull)) : resist(pull);
      const will = pull < 0 && free && dismisses(-at.current.x * by, y - startY, width);
      if (will !== ready) {
        setReady((ready = will));
        if (will) haptic("medium");
      }
      place();
    };
    const stop = (ev?: TouchEvent) => {
      letGo.current = null;
      target.removeEventListener("touchmove", onMove);
      target.removeEventListener("touchend", stop);
      target.removeEventListener("touchcancel", stop);
      if (!from) return;
      held.current = false;
      swipedAt.current = performance.now();
      const { cards, onTurn, onDismiss } = latest.current;
      const card = cards[0]!.id;
      const over = ev?.type === "touchend";
      // As the word behind it says, whatever speed it has
      if (over && ready && onDismiss) {
        // Also for BoardMotion, when it was the last card
        root.current!.dataset.flung = "";
        onDismiss();
        // Unless it is already on its way
        requestAnimationFrame(() => {
          if (last.current?.id !== card || !root.current) return;
          delete root.current.dataset.flung;
          setReady(false);
          settle();
        });
        return;
      }
      setReady(false);
      const oldest = trail[0];
      const newest = trail.at(-1);
      const moving = over && oldest && newest && ev.timeStamp - newest.t < 80 && newest.t > oldest.t;
      const speed = moving ? (-1000 * (newest.x - oldest.x)) / (newest.t - oldest.t) / way.current.by : 0;
      at.current.v = speed;
      const turns = speed > FLICK || (speed > -FLICK && at.current.x + speed * CARRY > TURN_AT);
      // Not for a flick that takes back the drag it came at the end of
      if (over && turns && cards.length > 1 && at.current.x > Math.max(0, from.at)) onTurn();
      else settle();
    };
    // On what was touched, since it hears the end of it even if its card goes meanwhile
    target.addEventListener("touchmove", onMove, { passive: true });
    target.addEventListener("touchend", stop);
    target.addEventListener("touchcancel", stop);
    letGo.current = () => stop();
  };

  return (
    <div
      ref={root}
      data-motion={`n:${top.id}`}
      data-stack=""
      onTouchStart={onTouchStart}
      onClickCapture={(e) => {
        // The end of a swipe is not a tap on where it ended
        if (e.timeStamp - swipedAt.current > 400) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      className={cn("relative isolate sm:-mx-3", under.length > 0 ? "mb-9" : "mb-5")}
    >
      <BeforeTurn
        top={top.id}
        look={(was) => {
          const el = move.current === 1 ? els.current.get(was) : undefined;
          copy.current = el ? (el.cloneNode(true) as HTMLElement) : null;
        }}
      />
      <PullLabel ref={label} hidden className="z-9">
        Dismiss
      </PullLabel>
      {inPage.map(({ item, i }) => (
        <div
          // One left for later lifts off like an answered one, and is under the others from then on
          key={`${item.id} ${item.state === "todo"}`}
          ref={(el) => void (el ? els.current.set(item.id, el) : els.current.delete(item.id))}
          {...(i === 0 ? { "data-nav-item": "", tabIndex: -1 } : { inert: true, "aria-hidden": true })}
          className={cn(
            "rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring",
            i === 0 ? "relative" : "absolute inset-0"
          )}
        >
          <div className="stack-surface" />
          {i <= 1 && <div className={cn("stack-body overflow-clip rounded-2xl p-3", i > 0 && "h-full")}>{children(item, i === 0)}</div>}
        </div>
      ))}
      {under.length > 0 && (
        // For a finger or a mouse. The button above does the same
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={onSpread}
          className="absolute inset-x-0 top-full h-8 cursor-pointer"
        />
      )}
    </div>
  );
}
