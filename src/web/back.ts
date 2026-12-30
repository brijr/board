import { type RefObject, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createVelocityTracker, projectDistance, solveSpring } from "@ui-sdk/react/gesture";
import { inApp } from "./native";

/**
 * Whether pages go in the browser's history. A Home Screen app on an iPhone has no back button, and
 * iOS answers a swipe from the screen's edge with a picture of the page before, sliding over ours.
 * With no history it leaves the swipe to us, and the iPhone app works the same way. `standalone` only
 * exists on iOS, so everything else keeps it.
 */
export const keepsHistory = (
  nav: { standalone?: boolean } = navigator as { standalone?: boolean },
  { width, height }: { width: number; height: number } = screen
): boolean => !inApp() && (nav.standalone !== true || Math.min(width, height) >= 640);

/** How far a post pushes the board aside, so every page goes back the same way. */
const PARALLAX = 0.28;
const SLOP = 8;
/** A touch that starts this close to the side means to go back, whatever it lands on. The stack of cards leaves it alone. */
const EDGE = 24;
const EDGE_SHADOW = "-12px 0 24px -12px rgb(0 0 0 / 0.25)";
/** The same feel as a drawer let go of: a flick counts, and otherwise where it was heading. */
const FLICK = 0.5;
const RATE = 0.99;
const RESPONSE = 0.34;
/** By then it is there, and so many points of the way are what the browser moves it along by itself. */
const SLIDE_MS = 480;
const FRAMES = 40;

/** Whether a page let go of `x` px in, at `velocity` px/ms, goes away. */
export function goesBack(x: number, velocity: number, width: number): boolean {
  if (Math.abs(velocity) >= FLICK) return velocity > 0;
  return x + projectDistance(velocity, RATE) > width / 2;
}

/** What a touch on `target` would scroll sideways within `page`, such as a row of pictures or a wide table. */
function sidewaysRow(target: Element, page: Element): HTMLElement | null {
  for (let el: Element | null = target; el && el !== page; el = el.parentElement) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return el;
  }
  return null;
}

/**
 * Keeps rows in `page` still under a finger that came in from the screen's edge. A drawer leaves a swipe
 * to a row that can scroll back, and with that row scrolled to the edge there would be no way to swipe the post away.
 */
export function useEdgeOverRows(enabled: boolean, page: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!enabled) return;
    let row: HTMLElement | null = null;
    const onStart = (e: TouchEvent) => {
      const target = e.target as Element;
      if (row || e.touches.length !== 1 || e.touches[0]!.clientX >= EDGE || !page.current?.contains(target)) return;
      row = sidewaysRow(target, page.current);
      if (row) row.style.overflowX = "hidden";
    };
    const onEnd = (e?: TouchEvent) => {
      if (e?.touches.length) return;
      row?.style.removeProperty("overflow-x");
      row = null;
    };
    window.addEventListener("touchstart", onStart, { passive: true, capture: true });
    window.addEventListener("touchend", onEnd, true);
    window.addEventListener("touchcancel", onEnd, true);
    return () => {
      window.removeEventListener("touchstart", onStart, true);
      window.removeEventListener("touchend", onEnd, true);
      window.removeEventListener("touchcancel", onEnd, true);
      onEnd();
    };
  }, [enabled, page]);
}

/** The board as it looked when you left it. */
export interface BoardCopy {
  el: HTMLElement;
  /** Darkens it for as long as something is over it. */
  shade: HTMLElement;
  scroll: number;
}

/** A page kept in <main> under the one that shows: which it is from below, and where it was scrolled to. */
interface Under {
  level: number;
  scroll: number;
}

/** Copies what shows of the board, or the page under it, to be seen behind a page that goes away. */
export function copyBoard(under?: Under): BoardCopy | null {
  const main = document.querySelector("main");
  const header = document.querySelector("header");
  if (!main || !header) return null;
  const top = header.getBoundingClientRect().bottom;
  const scroll = under?.scroll ?? window.scrollY;
  // Not another <main>, which would be found instead of the real one
  const inner = document.createElement("div");
  inner.className = main.className;
  inner.style.cssText = main.style.cssText;
  for (const name of LIFTED) inner.style.removeProperty(name);
  inner.append(...main.cloneNode(true).childNodes);

  // Rows out of sight only leave their room
  const rows = main.querySelectorAll<HTMLElement>("[data-motion]");
  const copies = inner.querySelectorAll<HTMLElement>("[data-motion]");
  const sizes = Array.from(rows, (row) => row.getBoundingClientRect());
  sizes.forEach((box, i) => {
    if (box.bottom > 0 && box.top < innerHeight) return;
    copies[i]!.style.height = `${box.height}px`;
    copies[i]!.replaceChildren();
  });
  if (under) inner.querySelectorAll<HTMLElement>("[data-level]").forEach((el, i) => (el.hidden = i !== under.level));
  for (const el of inner.querySelectorAll("*")) {
    for (const name of ["id", "name", "data-motion", "data-nav-item", "data-choice", "data-shortcut"]) el.removeAttribute(name);
  }
  Object.assign(inner.style, { position: "absolute", top: `${main.getBoundingClientRect().top + window.scrollY - scroll - top}px`, left: "0", right: "0" });

  const el = document.createElement("div");
  el.inert = true;
  el.setAttribute("aria-hidden", "true");
  el.dataset.ghost = "";
  Object.assign(el.style, { position: "fixed", inset: `${top}px 0 0`, overflow: "hidden" });
  const shade = document.createElement("div");
  shade.className = "absolute inset-0 bg-black/25 dark:bg-black/60";
  el.append(inner, shade);
  return { el, shade, scroll };
}

/** What a page wears while it moves over another one. */
const LIFTED = ["transform", "position", "z-index", "min-height", "background", "box-shadow"];

function lift(main: HTMLElement) {
  Object.assign(main.style, {
    position: "relative",
    zIndex: "1",
    minHeight: "100dvh",
    background: "var(--background)",
    boxShadow: EDGE_SHADOW,
  });
}

const putDown = (main: HTMLElement) => LIFTED.forEach((name) => main.style.removeProperty(name));

/** Two pages on their way, until they are there. */
interface Slide {
  /** How far to the side <main> is, and how fast it goes. */
  now: () => { x: number; velocity: number };
  /** Lets go of <main>. A copy that is leaving goes on by itself. */
  stop: () => void;
}

let slide: Slide | null = null;
let starting = false;
const leaving = new Set<() => void>();

/** Takes hold of a page that is still coming in, and says how far to the side it was. */
function catchSlide(): number {
  const { x } = slide?.now() ?? { x: 0 };
  slide?.stop();
  for (const clear of leaving) clear();
  return Math.max(0, x);
}

/** For when another page shows than the one that is sliding. */
export const endSlide = () => void (starting || catchSlide());

/**
 * Makes a `change` that opens a page in <main> over this one, or goes back to one under it, and moves the two
 * the way a post does. The page you go to is there at once, so nothing you tap has to wait, and one that was
 * still moving goes on from where it is. Only on a phone, since a wider page has no edge to come from.
 */
export function slidePages(way: "in" | "out", change: () => void) {
  const main = document.querySelector("main");
  if (!main || innerWidth >= 640 || matchMedia("(prefers-reduced-motion: reduce)").matches) return flushSync(change);
  const width = innerWidth;
  const { x, velocity } = slide?.now() ?? { x: 0, velocity: 0 };
  const copy = copyBoard();
  slide?.stop();
  starting = true;
  flushSync(change);
  starting = false;
  if (!copy) return;

  const { el, shade } = copy;
  const [start, end] = way === "in" ? [width, 0] : [x, width];
  const spring = solveSpring(RESPONSE, 1, start - end, way === "in" ? 0 : velocity);
  const over = (at: number) => at;
  const under = (at: number) => PARALLAX * (Math.min(at, width) - width);
  const move = (what: HTMLElement, frame: (at: number) => Keyframe) =>
    what.animate(
      Array.from({ length: FRAMES + 1 }, (_, i) => frame(i === FRAMES ? end : end + spring.position((i / FRAMES) * SLIDE_MS))),
      { duration: SLIDE_MS, fill: "both" }
    );
  const across = (what: HTMLElement, place: (at: number) => number) =>
    move(what, (at) => ({ transform: `translate3d(${place(at)}px, 0, 0)` }));

  if (way === "in") {
    main.before(el);
    lift(main);
  } else {
    // The copy is the page that goes, and what was under it is <main> by now
    shade.style.cssText = `position: fixed; top: ${el.style.top}; pointer-events: none`;
    Object.assign(el.style, { zIndex: "2", background: "var(--background)", boxShadow: EDGE_SHADOW, pointerEvents: "none" });
    main.after(shade, el);
  }
  const [mains, copys] = way === "in" ? [over, under] : [under, over];
  const page = across(main, mains);
  const other = across(el, copys);
  move(shade, (at) => ({ opacity: Math.max(0, 1 - at / width) }));

  const began = performance.now();
  const clear = () => {
    el.remove();
    shade.remove();
    leaving.delete(clear);
  };
  const mine: Slide = {
    now: () => {
      const t = performance.now() - began;
      return { x: mains(end + spring.position(t)), velocity: spring.velocity(t) * (way === "in" ? 1 : PARALLAX) };
    },
    stop: () => {
      slide = null;
      page.cancel();
      putDown(main);
      if (way === "in") clear();
    },
  };
  slide = mine;
  if (way === "out") leaving.add(clear);
  other.onfinish = () => {
    if (slide === mine) mine.stop();
    clear();
  };
}

/** Lets a swipe to the right take away the page in `main`, with what is `behind` it coming back. */
export function useSwipeBack(enabled: boolean, behind: () => BoardCopy | null, onBack: () => void) {
  const latest = useRef({ behind, onBack });
  latest.current = { behind, onBack };

  useEffect(() => {
    const main = document.querySelector("main");
    if (!enabled || !main) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const speed = createVelocityTracker();
    let touch: { id: number; x: number; y: number; edge: boolean; row: boolean } | null = null;
    let shown: BoardCopy | null = null;
    let dragging = false;
    let x = 0;
    let frame = 0;

    const place = (next: number) => {
      x = Math.max(0, next);
      main.style.transform = `translate3d(${x}px, 0, 0)`;
      const from = still.matches ? 0 : PARALLAX * (innerWidth - x);
      if (!shown) return;
      shown.el.style.transform = `translate3d(${-from}px, 0, 0)`;
      shown.shade.style.opacity = String(Math.max(0, 1 - x / innerWidth));
    };
    const pickUp = () => {
      shown = latest.current.behind();
      if (shown) main.before(shown.el);
      lift(main);
    };
    const letGo = () => {
      cancelAnimationFrame(frame);
      shown?.el.remove();
      shown = null;
      dragging = false;
      x = 0;
      putDown(main);
    };
    const settle = (velocity: number) => {
      const leaves = goesBack(x, velocity, innerWidth);
      const to = leaves ? innerWidth : 0;
      const finish = () => {
        if (!leaves) return letGo();
        const scroll = shown?.scroll;
        // The board is drawn under its copy, so there is nothing to see of the change
        flushSync(() => latest.current.onBack());
        if (scroll !== undefined) window.scrollTo({ top: scroll, behavior: "instant" });
        letGo();
      };
      if (still.matches) return finish();
      const spring = solveSpring(RESPONSE, 1, x - to, velocity);
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.max(0, now - start);
        const left = spring.position(t);
        if (Math.abs(left) < 0.5 || t > 900) return finish();
        place(to + left);
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };

    const onStart = (e: TouchEvent) => {
      const t = e.touches[0]!;
      const target = e.target as Element;
      touch = null;
      if (dragging || e.touches.length !== 1 || document.querySelector('[role="dialog"], [role="menu"]')) return;
      if (!main.contains(target) || innerWidth >= 640) return;
      const edge = t.clientX < EDGE;
      if (!edge) {
        if (target.closest("[data-gallery], input, textarea, select, [role=radiogroup]") || sidewaysRow(target, main)) return;
        // Something else in the page that moves sideways
        for (let el: Element | null = target; el && el !== main; el = el.parentElement) {
          if (getComputedStyle(el).touchAction.includes("pan-y")) return;
        }
      }
      touch = { id: t.identifier, x: t.clientX, y: t.clientY, edge, row: edge && sidewaysRow(target, main) !== null };
      speed.reset();
      speed.add(e.timeStamp, t.clientX);
    };
    const onMove = (e: TouchEvent) => {
      const t = touch && Array.from(e.touches).find((t) => t.identifier === touch!.id);
      if (!touch || !t) return;
      if (e.touches.length > 1 && !dragging) return void (touch = null);
      const dx = t.clientX - touch.x;
      const dy = t.clientY - touch.y;
      if (!dragging) {
        // iOS gives the whole touch to the row unless its very first move is refused
        if (touch.row && dx > 0 && dx >= Math.abs(dy)) e.preventDefault();
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
        if (dx <= 0 || Math.abs(dy) > Math.abs(dx) * (touch.edge ? 1.5 : 1)) return void (touch = null);
        dragging = true;
        // From here on, or it would jump by what it took to tell. One that was still coming in is caught where it is
        touch.x = t.clientX - catchSlide();
        pickUp();
      }
      e.preventDefault();
      e.stopPropagation();
      speed.add(e.timeStamp, t.clientX);
      place(t.clientX - touch.x);
    };
    const onEnd = (e: TouchEvent) => {
      if (!touch || Array.from(e.touches).some((t) => t.identifier === touch!.id)) return;
      touch = null;
      if (dragging) settle(e.type === "touchend" ? speed.velocity(e.timeStamp) : 0);
    };

    const active = { passive: false, capture: true };
    window.addEventListener("touchstart", onStart, { passive: true, capture: true });
    window.addEventListener("touchmove", onMove, active);
    window.addEventListener("touchend", onEnd, true);
    window.addEventListener("touchcancel", onEnd, true);
    return () => {
      window.removeEventListener("touchstart", onStart, true);
      window.removeEventListener("touchmove", onMove, true);
      window.removeEventListener("touchend", onEnd, true);
      window.removeEventListener("touchcancel", onEnd, true);
      letGo();
    };
  }, [enabled]);
}
