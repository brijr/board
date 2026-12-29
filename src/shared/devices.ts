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

export interface DevicesState {
  /** The device this very request came from. Null while Board doesn't know it. */
  you: KnownDevice | null;
  /** Where to confirm something: the phone's name, or "another device". Null when there is no such device yet. */
  confirmOn: string | null;
  devices: KnownDevice[];
  /** What waits for this device to say. */
  asks: DeviceAsk[];
  /** How it stands with this browser, when it asked to be confirmed. */
  mine?: MyAsk;
}

/** What a browser sends its key in when the address it is on isn't Board's alone. */
export const DEVICE_HEADER = "x-board-device";
/** Where the page keeps it then. The app's first name on purpose, as in the rest of localStorage. */
export const DEVICE_KEY = "bodo:device";
/** What a refusal says is missing: this browser has to be confirmed. */
export type Missing = "device";
