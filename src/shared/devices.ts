/** What Settings and the command line are told about the human's own devices. Never a key itself. */

/** A phone is known by what Tailscale calls it. A browser has a key of its own, and works on one computer. */
export type DeviceKind = "phone" | "browser";

export interface KnownDevice {
  id: string;
  kind: DeviceKind;
  name: string;
  /** The computer a browser is on. */
  computer: string | null;
  /** How it came to count. */
  since: "phone" | "first" | "confirmed" | "computer";
  createdAt: string;
  usedAt: string | null;
  /** The human said it isn't theirs, or no longer. */
  off?: true;
}

/** "iphone", or "Safari on studio" */
export const deviceLabel = ({ name, computer }: Pick<KnownDevice, "name" | "computer">): string =>
  computer ? `${name.split(", ").at(-1)} on ${computer}` : name;

/** A browser that says it is the human's. Only a device that may confirm it is told the numbers. */
export interface DeviceAsk {
  id: string;
  /** "Safari on studio" */
  from: string;
  /** One of them is on that browser's screen. */
  numbers: number[];
  until: string;
}

/** What the card is called that asks it, in front of the id. */
export const CONFIRM = "confirm:";

/** The same as the browser that asked sees it. */
export interface MyAsk {
  id: string;
  /** To pick on the other device. Gone once that is over. */
  number?: number;
  /** No is what the human said, over is that nobody did, and stopped is that the browser took it back. */
  state: "open" | "yes" | "no" | "over" | "stopped";
  until: string;
}

/** Something a browser of the human's wants to change that only goes through once they allow it on their phone. */
export interface ChangeAsk {
  id: string;
  /** "Always yes to merges in storefront" */
  what: string;
  from: string;
  until: string;
}

/** Board's answer when it doesn't do something yet. */
export interface Refusal {
  error: string;
  /** This browser has to be confirmed, or the phone has to allow it. */
  missing?: Missing;
  /** What was asked on the phone. Sent again with its id in `ASK_HEADER`, it goes through once that is allowed. */
  ask?: ChangeAsk & {
    on: string;
    /** That phone hasn't opened Board yet, and may be one that nobody uses. */
    unopened?: true;
  };
}

/** Board only counts what isn't from a device of the human's, or also says so, or turns it away. */
export const CHECKS = ["count", "watch", "on"] as const;
export type Check = (typeof CHECKS)[number];

/** What only the human does. `card` is hiding one from T3, `workflow` answering one there, and `message` writing to a thread. */
export type Act = "answer" | "dismiss" | "task" | "post" | "later" | "card" | "nudge" | "workflow" | "message";

/** How often something was done in the human's name, and by what. */
export interface Counted {
  act: Act;
  /** "Safari on studio" */
  sender: string;
  yours: boolean;
  n: number;
}

/** On an answer that isn't from one of them. */
export const NOT_YOURS = "Not from a device of yours";

export interface DevicesState {
  /** The device this very request came from. Null while Board doesn't know it. */
  you: KnownDevice | null;
  /** Where to confirm something: the phone's name, or "another device". Null when there is no such device yet. */
  confirmOn: string | null;
  devices: KnownDevice[];
  /** What waits for this device to say. */
  asks: DeviceAsk[];
  changes: ChangeAsk[];
  /** How it stands with this browser, when it asked to be confirmed. */
  mine?: MyAsk;
  check: Check;
  /** The last week. */
  counted: Counted[];
}

/** What a browser sends its key in when the address it is on isn't Board's alone. */
export const DEVICE_HEADER = "x-board-device";
/** Where the page keeps it then. The app's first name on purpose, as in the rest of localStorage. */
export const DEVICE_KEY = "bodo:device";
/** Names what the phone was asked. */
export const ASK_HEADER = "x-board-ask";
export type Missing = "device" | "phone";
