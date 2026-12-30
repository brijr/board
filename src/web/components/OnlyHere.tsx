import { linkClass } from "./Demo";

/** Why nothing else can open a board that is only on its own computer, and what changes that. */
export const OnlyHere = ({ orElse }: { orElse: string }) => (
  <>
    Only this computer can open Board so far. For your phone and other computers, start{" "}
    <a href="https://tailscale.com" target="_blank" rel="noreferrer" className={linkClass}>
      Tailscale
    </a>{" "}
    and restart Board, {orElse}
  </>
);
