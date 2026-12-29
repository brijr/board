import { createVelocityTracker } from "@ui-sdk/react/gesture";
import {
  type Box,
  type Point,
  type Range,
  type View,
  NORMAL,
  clamp,
  firm,
  firmScale,
  glide,
  inPlace,
  mostScale,
  restingPlaces,
  settled,
  soft,
  softScale,
  tapScale,
  zoomAt,
} from "./zoom";

export const ZOOM_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
const ZOOM_MS = 260;
/** For a key or a notch of the wheel, which come one after the other. */
const STEP_MS = 160;
/** How long a tap is, and how soon the next one makes it a double tap. */
const TAP_MS = 300;
const TAP_NEAR = 40;
/** How far a finger or the mouse goes before it is moving the picture. */
const SLOP = 8;
const MOUSE_SLOP = 3;
/** The wheel is done when nothing comes for this long. */
const WHEEL_REST = 160;
/** How far one notch of a wheel zooms, at most, and what counts as one. A trackpad sends far smaller steps. */
const NOTCH = 40;

export interface Zoom {
  /** Whether it is zoomed in, or about to be. */
  readonly on: boolean;
  /** Whether the press that ends in this click moved the picture. */
  readonly moved: boolean;
  /** Zooms in on a spot of the screen, or back. In the middle without one. */
  toggle: (at?: { clientX: number; clientY: number }) => void;
  /** Zooms in or out by this much. */
  by: (factor: number) => void;
  /** Moves the picture this far. */
  move: (dx: number, dy: number) => void;
  reset: () => void;
  /** Stops for good with the picture as it is. */
  stop: () => void;
}

interface Watch {
  /** Reads how much of the screen is under the clock and the corners. */
  safe: HTMLElement;
  /** Takes over from whatever else was moving the picture. */
  onTake: () => void;
  onChange: (on: boolean) => void;
  /** At rest at this many times its normal size. */
  onRest: (scale: number) => void;
}

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Lets you zoom in on the picture that `track` shows, with fingers, a mouse or a trackpad. While
 * something moves only the transform changes. At rest the picture is laid out as large as it shows, or
 * Safari would go on stretching the small copy it drew at first.
 */
export function watchZoom(track: HTMLElement, { safe, onTake, onChange, onRest }: Watch): Zoom {
  let img: HTMLImageElement | null = null;
  /** The size it is laid out in, times its normal one. */
  let drawn = 1;
  let view = NORMAL;
  /** Where it is or is on its way to. */
  let goal = NORMAL;
  /** Where the picture normally is, and what there is for it. */
  let normal: Box = { left: 0, top: 0, width: 1, height: 1 };
  let screen: Box = normal;
  let tapped = 1;
  let known = false;
  /** Stops what moves by itself. */
  let halt: (() => void) | null = null;
  let gliding = false;
  /** On its way to another size, which a drag waits for: it would leave it halfway. */
  let sizing = false;
  let stopped = false;
  let on = false;

  let mode: "none" | "pinch" | "drag" | "spent" = "none";
  /** What was taken hold of: how it was then, before the soft edges, and where the fingers or the mouse were. */
  let hold = { view: NORMAL, scale: 1, x: 0, y: 0, at: NORMAL as Point, apart: 1 };
  const speedX = createVelocityTracker();
  const speedY = createVelocityTracker();

  const css = (v: View) => `translate(${v.x}px, ${v.y}px) scale(${v.scale / drawn})`;
  const place = () => void (img!.style.transform = css(view));
  const spot = (at: { clientX: number; clientY: number }): Point => ({ x: at.clientX - normal.left, y: at.clientY - normal.top });
  const middle = (): Point => ({
    x: screen.left + screen.width / 2 - normal.left,
    y: screen.top + screen.height / 2 - normal.top,
  });
  const places = () => restingPlaces(view.scale, normal, screen);

  /** Lays it out in the size it shows, in the same place and with the same room around it. */
  function draw(scale: number) {
    if (scale !== drawn) {
      const { width, height } = normal;
      // Safari would take it away until it has been decoded for the new size
      img!.decoding = "sync";
      Object.assign(img!.style, {
        width: `${width * scale}px`,
        height: `${height * scale}px`,
        maxWidth: "none",
        maxHeight: "none",
        margin: `0 ${width * (1 - scale)}px ${height * (1 - scale)}px 0`,
      });
      drawn = scale;
    }
    place();
  }

  /** Keeps what is drawn from being stretched to more than twice its size on the way to this one. */
  const ready = (scale: number) => (scale >= drawn * 2 ? draw(scale / 2) : place());

  function forget() {
    halt?.();
    if (img) {
      for (const a of img.getAnimations()) a.cancel();
      img.style.cssText = "";
    }
    track.style.transition = "";
    drawn = 1;
    view = goal = NORMAL;
    known = false;
  }

  function measure() {
    track.scrollLeft = Math.round(track.scrollLeft / track.clientWidth) * track.clientWidth;
    const box = img!.getBoundingClientRect();
    normal = { left: box.left, top: box.top, width: box.width / drawn, height: box.height / drawn };
    const all = track.getBoundingClientRect();
    const inset = getComputedStyle(safe);
    const [top, right, bottom, left] = [inset.paddingTop, inset.paddingRight, inset.paddingBottom, inset.paddingLeft].map(parseFloat);
    screen = { left: all.left + left!, top: all.top + top!, width: all.width - left! - right!, height: all.height - top! - bottom! };
    tapped = tapScale({ width: Number(img!.getAttribute("width")) }, normal, screen);
    known = true;
  }

  /** Takes hold of the picture as it is on the screen now, whatever was moving it. */
  function take() {
    // At its normal size it may have been swiped or pulled since
    if (goal.scale === 1) known = false;
    if (known && !halt) return;
    if (!known) {
      const next = track.querySelectorAll("img")[Math.round(track.scrollLeft / track.clientWidth)]!;
      if (next !== img) forget();
      img = next;
    }
    const seen = img!.getBoundingClientRect();
    halt?.();
    for (const a of img!.getAnimations()) a.cancel();
    if (!known) {
      onTake();
      track.style.transition = "none";
      track.style.transform = "none";
      img!.style.transform = "none";
      img!.style.willChange = "transform";
      measure();
    }
    view = { scale: seen.width / normal.width, x: seen.left - normal.left, y: seen.top - normal.top };
    place();
  }

  const tell = () => {
    const now = mode === "pinch" || goal.scale > 1;
    if (now !== on) onChange((on = now));
  };

  function rest() {
    halt = null;
    gliding = sizing = false;
    // On whole pixels, or the picture would be drawn a little between them
    const sharp = (at: number, from: number) => Math.round((from + at) * devicePixelRatio) / devicePixelRatio - from;
    view = goal.scale === 1 ? NORMAL : { ...goal, x: sharp(goal.x, normal.left), y: sharp(goal.y, normal.top) };
    goal = view;
    if (view.scale === 1) forget();
    else draw(view.scale);
    track.style.transition = "";
    // For the cursor: all of it shows, so there is nothing to move
    const { x, y } = places();
    track.toggleAttribute("data-fits", x[0] === x[1] && y[0] === y[1]);
    tell();
    onRest(view.scale);
  }

  /** Brings it there from where it is on the screen. */
  function go(to: View, ms = ZOOM_MS) {
    take();
    ready(to.scale);
    goal = to;
    tell();
    const from = css(view);
    sizing = view.scale !== to.scale;
    view = to;
    if (from === css(to) || reducedMotion()) return rest();
    place();
    const motion = img!.animate([{ transform: from }, { transform: css(to) }], { duration: ms, easing: ZOOM_EASING });
    halt = () => {
      motion.onfinish = null;
      motion.cancel();
      halt = null;
      sizing = false;
    };
    motion.onfinish = rest;
  }

  const settle = (about: Point = middle()) => go(settled(view, mostScale(tapped), about, normal, screen));

  /** Lets go of it at the speed it has. */
  function letGo(vx: number, vy: number) {
    const still = reducedMotion();
    // A zoom that was caught when it had hardly begun
    if (settled(view, mostScale(tapped), middle(), normal, screen).scale !== view.scale) return settle();
    const { x, y } = places();
    const moves = (range: Range, speed: number) => (still || range[0] === range[1] ? 0 : speed);
    const gx = glide(view.x, moves(x, vx), x);
    const gy = glide(view.y, moves(y, vy), y);
    const lasts = Math.max(gx.lasts, gy.lasts);
    goal = { scale: view.scale, x: gx.at(lasts), y: gy.at(lasts) };
    if (still || lasts === 0) return rest();
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.max(0, now - start);
      if (t >= lasts) return rest();
      view = { scale: view.scale, x: gx.at(t), y: gy.at(t) };
      place();
      frame = requestAnimationFrame(step);
    };
    let frame = requestAnimationFrame(step);
    gliding = true;
    halt = () => {
      cancelAnimationFrame(frame);
      halt = null;
      gliding = false;
    };
  }

  // ---------------------------------------------------------------- two fingers

  function grab(at: { clientX: number; clientY: number }, apart: number) {
    mode = "pinch";
    take();
    hold = { ...hold, view, scale: firmScale(view.scale, mostScale(tapped)), at: spot(at), apart };
    goal = view;
    tell();
  }

  function pinch(at: { clientX: number; clientY: number }, apart: number) {
    const scale = softScale((hold.scale * apart) / hold.apart, mostScale(tapped));
    view = goal = zoomAt(hold.view, scale, hold.at, spot(at));
    if (scale >= drawn * 2) draw(scale);
    else place();
  }

  // ---------------------------------------------------------------- one finger, or the mouse

  function lift(at: { clientX: number; clientY: number }) {
    mode = "drag";
    take();
    const { x, y } = places();
    hold = { ...hold, x: firm(view.x, x, screen.width), y: firm(view.y, y, screen.height), at: spot(at) };
    speedX.reset();
    speedY.reset();
  }

  function drag(at: { clientX: number; clientY: number }, time: number) {
    const { x, y } = places();
    const to = spot(at);
    // The way it can't go it keeps still, or a tall one would sway as you read it
    const follow = (now: number, wants: number, range: Range, room: number) =>
      range[0] === range[1] ? now : soft(wants, range, room);
    view = {
      scale: view.scale,
      x: follow(view.x, hold.x + to.x - hold.at.x, x, screen.width),
      y: follow(view.y, hold.y + to.y - hold.at.y, y, screen.height),
    };
    goal = view;
    speedX.add(time, view.x);
    speedY.add(time, view.y);
    place();
  }

  // ---------------------------------------------------------------- touch

  /** How many fingers are on it. */
  let touching = 0;
  let press: { x: number; y: number; time: number; still: boolean; alone: boolean } | null = null;
  let lastTap: { x: number; y: number; time: number } | null = null;
  let lastTouch = -Infinity;

  const fingers = (e: TouchEvent) => Array.from(e.touches).filter((t) => track.contains(t.target as Node));
  const between = (a: Touch, b: Touch) => ({ clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });
  const apart = (a: Touch, b: Touch) => Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));

  const onTouchStart = (e: TouchEvent) => {
    if (stopped) return;
    lastTouch = e.timeStamp;
    const [a, b] = fingers(e);
    touching = fingers(e).length;
    if (a && b) {
      press = lastTap = null;
      if (e.cancelable) e.preventDefault();
      // Already on its way to the next picture, which only this ends
      else track.style.overflowX = "hidden";
      return grab(between(a, b), apart(a, b));
    }
    if (!a || mode !== "none") return;
    press = { x: a.clientX, y: a.clientY, time: e.timeStamp, still: true, alone: true };
    if (gliding) take();
  };

  const onTouchMove = (e: TouchEvent) => {
    if (stopped) return;
    const [a, b] = fingers(e);
    if (!a) return;
    if ((on || mode !== "none") && e.cancelable) e.preventDefault();
    if (mode === "pinch" && b) return pinch(between(a, b), apart(a, b));
    if (mode === "drag") return drag(a, e.timeStamp);
    if (!press || (press.still && Math.hypot(a.clientX - press.x, a.clientY - press.y) < SLOP)) return;
    press.still = false;
    if (mode === "none" && on && !sizing) lift(a);
  };

  const onTouchEnd = (e: TouchEvent) => {
    if (stopped) return;
    lastTouch = e.timeStamp;
    const [a, b] = fingers(e);
    touching = fingers(e).length;
    if (a && b) return grab(between(a, b), apart(a, b));
    if (mode === "pinch") {
      const most = mostScale(tapped);
      mode = "none";
      if (a && settled(view, most, middle(), normal, screen).scale === view.scale) {
        // The finger that is left can go on moving it
        press = { x: a.clientX, y: a.clientY, time: e.timeStamp, still: true, alone: false };
        return tell();
      }
      settle(hold.at);
      if (a) mode = "spent";
      return end(a);
    }
    if (a) return;
    const was = press;
    press = null;
    if (mode === "drag") {
      mode = "none";
      if (e.type === "touchend") letGo(speedX.velocity(e.timeStamp), speedY.velocity(e.timeStamp));
      else letGo(0, 0);
      return end();
    }
    mode = "none";
    end();
    if (e.type === "touchend" && was?.still && was.alone && e.timeStamp - was.time < TAP_MS) {
      const near = lastTap && Math.hypot(was.x - lastTap.x, was.y - lastTap.y) < TAP_NEAR;
      if (near && was.time - lastTap!.time < TAP_MS) {
        lastTap = null;
        // Or it would also be a click, and beside the picture that closes it
        if (e.cancelable) e.preventDefault();
        return toggle({ clientX: was.x, clientY: was.y });
      }
      lastTap = { x: was.x, y: was.y, time: e.timeStamp };
    }
    // Stopped by the finger while it was past an edge
    if (on && !halt) settle();
  };

  const end = (left?: Touch) => {
    if (!left) track.style.overflowX = "";
  };

  // ---------------------------------------------------------------- mouse and trackpad

  let mouse: { id: number; x: number; y: number; moved: boolean } | null = null;

  const onPointerDown = (e: PointerEvent) => {
    if (stopped) return;
    mouse = e.pointerType === "mouse" && e.button === 0 && on ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false } : null;
    if (mouse && gliding) take();
  };
  const onPointerMove = (e: PointerEvent) => {
    if (stopped || !mouse || e.pointerId !== mouse.id) return;
    if (!mouse.moved) {
      if (Math.hypot(e.clientX - mouse.x, e.clientY - mouse.y) < MOUSE_SLOP) return;
      mouse.moved = true;
      // Not before, or a click beside the picture would no longer be one there
      track.setPointerCapture(e.pointerId);
      if (!("fits" in track.dataset)) track.dataset.moving = "";
    }
    if (mode === "none" && on && !sizing) lift(e);
    if (mode === "drag") drag(e, e.timeStamp);
  };
  const onPointerUp = (e: PointerEvent) => {
    if (stopped || !mouse || e.pointerId !== mouse.id) return;
    const { moved } = mouse;
    // Kept if it moved, for the click that follows
    if (moved) mouse.id = -1;
    else mouse = null;
    delete track.dataset.moving;
    const dragged = mode === "drag";
    mode = "none";
    if (dragged) {
      if (e.type === "pointerup") letGo(speedX.velocity(e.timeStamp), speedY.velocity(e.timeStamp));
      else letGo(0, 0);
    } else if (on && !halt) settle();
  };

  const onDoubleClick = (e: MouseEvent) => {
    // Fingers have had theirs
    if (stopped || e.timeStamp - lastTouch < 1000) return;
    if (on || e.target instanceof HTMLImageElement) toggle(e);
  };
  // A double click also selects, and a drag also picks up the picture
  const onMouseDown = (e: MouseEvent) => (on || e.detail > 1) && e.preventDefault();
  const onDragStart = (e: DragEvent) => on && e.preventDefault();

  let wheelRest: ReturnType<typeof setTimeout> | undefined;
  const wheeled = () => {
    clearTimeout(wheelRest);
    wheelRest = setTimeout(() => {
      wheelRest = undefined;
      if (!stopped && mode === "none" && !halt && known) settle();
    }, WHEEL_REST);
  };

  const onWheel = (e: WheelEvent) => {
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1;
    const zooms = e.ctrlKey || e.metaKey;
    // What is left of a swipe that moved the picture must not turn to the next one
    if (!zooms && !on && !wheelRest) return;
    e.preventDefault();
    if (stopped || mode !== "none") return;
    if (zooms) {
      const dy = clamp(e.deltaY * unit, [-NOTCH, NOTCH]);
      const notch = Math.abs(dy) === NOTCH;
      take();
      const from = notch ? goal : view;
      const to = clamp(from.scale * Math.exp(-dy / 100), [1, mostScale(tapped)]);
      const next = inPlace(zoomAt(from, to, spot(e)), normal, screen);
      if (notch) return go(next, STEP_MS);
      view = goal = next;
      if (to >= drawn * 2) draw(to);
      else place();
      tell();
    } else if (on) {
      take();
      const sideways = e.shiftKey && e.deltaX === 0;
      const dx = (sideways ? e.deltaY : e.deltaX) * unit;
      const dy = (sideways ? 0 : e.deltaY) * unit;
      view = goal = inPlace({ scale: view.scale, x: view.x - dx, y: view.y - dy }, normal, screen);
      place();
    }
    wheeled();
  };

  // A trackpad in Safari. On an iPhone they come with the touches, which have it already
  const onGesture = (event: Event) => {
    const e = event as Event & { scale: number; clientX: number; clientY: number };
    e.preventDefault();
    if (stopped || touching || e.timeStamp - lastTouch < 1000 || mode === "drag") return;
    if (e.type === "gesturestart") grab(e, 1);
    else if (mode === "pinch" && e.type === "gesturechange") pinch(e, e.scale);
    else if (mode === "pinch") {
      mode = "none";
      settle(hold.at);
    }
  };

  // ---------------------------------------------------------------- everything else

  function toggle(at?: { clientX: number; clientY: number }) {
    if (stopped || mode !== "none") return;
    if (goal.scale > 1) return go(NORMAL);
    take();
    // A tap that just missed the picture is for its nearest edge
    const to = at ? spot(at) : middle();
    const about = {
      x: clamp(to.x, [view.x, view.x + normal.width * view.scale]),
      y: clamp(to.y, [view.y, view.y + normal.height * view.scale]),
    };
    go(inPlace(zoomAt(view, tapped, about), normal, screen));
  }

  // One that is opened again as it goes away still has what it closed with
  for (const el of track.querySelectorAll("img")) {
    for (const a of el.getAnimations()) a.cancel();
    el.style.cssText = "";
  }

  /** The phone was turned, or the window changed: the same spot stays in the middle, in the same size. */
  const resized = new ResizeObserver(() => {
    if (!known) return;
    if (!on) return forget();
    const from = goal;
    const at = middle();
    const across = (at.x - from.x) / (normal.width * from.scale);
    const along = (at.y - from.y) / (normal.height * from.scale);
    const width = normal.width * from.scale;
    const turned = track.querySelectorAll("img");
    forget();
    press = lastTap = null;
    mode = touching ? "spent" : "none";
    track.scrollLeft = Array.from(turned).indexOf(img!) * track.clientWidth;
    img!.style.willChange = "transform";
    measure();
    const scale = width / normal.width;
    const now = middle();
    view = { scale, x: now.x - across * width, y: now.y - along * width * (normal.height / normal.width) };
    goal = view = settled(view, mostScale(tapped), now, normal, screen);
    rest();
  });
  resized.observe(track);

  const active = { passive: false };
  const listeners: Array<[string, (e: never) => void]> = [
    ["touchstart", onTouchStart],
    ["touchmove", onTouchMove],
    ["touchend", onTouchEnd],
    ["touchcancel", onTouchEnd],
    ["pointerdown", onPointerDown],
    ["pointermove", onPointerMove],
    ["pointerup", onPointerUp],
    ["pointercancel", onPointerUp],
    ["dblclick", onDoubleClick],
    ["mousedown", onMouseDown],
    ["dragstart", onDragStart],
  ];
  // Over the controls too, or the page behind would zoom
  const all = track.parentElement!;
  const over: typeof listeners = [
    ["wheel", onWheel],
    ["gesturestart", onGesture],
    ["gesturechange", onGesture],
    ["gestureend", onGesture],
  ];
  for (const [name, listen] of listeners) track.addEventListener(name, listen as EventListener, active);
  for (const [name, listen] of over) all.addEventListener(name, listen as EventListener, active);

  return {
    get on() {
      return on;
    },
    get moved() {
      return mouse?.moved === true;
    },
    toggle,
    by(factor) {
      if (stopped || mode !== "none") return;
      take();
      const scale = clamp(goal.scale * factor, [1, mostScale(tapped)]);
      go(settled(zoomAt(goal, scale, middle()), mostScale(tapped), middle(), normal, screen), STEP_MS);
    },
    move(dx, dy) {
      if (stopped || mode !== "none" || !on) return;
      take();
      go(inPlace({ ...goal, x: goal.x + dx, y: goal.y + dy }, normal, screen), STEP_MS);
    },
    reset() {
      if (!stopped && on) go(NORMAL);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      halt?.();
      clearTimeout(wheelRest);
      resized.disconnect();
      for (const [name, listen] of listeners) track.removeEventListener(name, listen as EventListener);
      for (const [name, listen] of over) all.removeEventListener(name, listen as EventListener);
    },
  };
}
