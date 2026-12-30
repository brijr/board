import { type AppOffer, GET_APP } from "../iphone";
import { isOnlyHere } from "../access";
import { CodeSnippet } from "./CodeSnippet";
import { SettingFold, SettingRow, settingNote } from "./SettingRow";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";

interface IphoneAppProps {
  offer: AppOffer;
  /** Where the app would open this board. */
  boardUrl: string;
}

const TITLE = "Board for iPhone";

/** Gets the app, and opens this board in it. On a computer that is about the phone beside it. */
export function IphoneApp({ offer: { onPhone, fromTestFlight }, boardUrl }: IphoneAppProps) {
  if (onPhone) {
    return (
      <SettingRow
        title={TITLE}
        hint={
          fromTestFlight
            ? "A free beta for iOS 27 or later. Get it from TestFlight, then Open shows this board in it."
            : "If you have built the app, this opens it on this board."
        }
        control={
          <div className="flex gap-2">
            {fromTestFlight && (
              <Button variant="outline" size="sm" aria-label="Get the app" render={<a href={GET_APP} target="_blank" rel="noreferrer" />}>
                Get
              </Button>
            )}
            {/* The app's links keep its first name, which copies already on a phone know */}
            <Button
              variant="outline"
              size="sm"
              aria-label="Open in the app"
              render={<a href={`bodo://connect?url=${encodeURIComponent(window.location.origin)}`} />}
            >
              Open
            </Button>
          </div>
        }
      />
    );
  }
  return (
    <SettingFold title={TITLE} hint="A free beta for iOS 27 or later.">
      <div className="flex items-center gap-4">
        <AppCode />
        <div className="min-w-0">
          <p className={settingNote}>Point your iPhone’s camera at this to get the app from TestFlight, or send yourself the link.</p>
          <CopyButton value={GET_APP} variant="outline" size="sm" className="mt-2.5">
            Copy link
          </CopyButton>
        </div>
      </div>
      <div className="mt-5">
        {isOnlyHere(boardUrl) ? (
          <p className={settingNote}>
            Your iPhone can’t open this board yet, only this computer can. Start Tailscale on both, restart Board, and its
            address for the app is here.
          </p>
        ) : (
          <CodeSnippet title="Then type this address in the app" code={boardUrl} />
        )}
      </div>
    </SettingFold>
  );
}

/** GET_APP as a QR code, drawn once: a number for each line of squares, the first square in its highest bit. */
export const CODE =
  "1fda1f7f 10578d41 174a925d 175fd95d 174c9a5d 10408641 1fd5557f 00196d00 16e33b4b 0d16dff1 147354a6 0f27a221 1e65c82c 0112aa47 18439ab7 " +
  "049f1392 0d65e79a 098f682e 106238f4 05234c84 0fdc7ffc 00175f1f 1fda9f5a 1055a518 174b0df7 175f71b9 17575f25 1042c11a 1fd7e7ca";
/** Around it stays empty, or a camera doesn't find it. */
const MARGIN = 4;

/** The squares of each line, true where it is dark. */
export const codeRows = (): boolean[][] => {
  const rows = CODE.split(" ");
  return rows.map((row) => Array.from(parseInt(row, 16).toString(2).padStart(rows.length, "0"), (bit) => bit === "1"));
};

function AppCode() {
  const rows = codeRows();
  const size = rows.length + 2 * MARGIN;
  const dark = rows.flatMap((row, y) => row.flatMap((on, x) => (on ? `M${x + MARGIN} ${y + MARGIN}h1v1h-1z` : []))).join("");
  return (
    // Dark on white in either theme, since not every camera reads it the other way round
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="A code that leads to the app on TestFlight"
      shapeRendering="crispEdges"
      className="size-31 shrink-0 rounded-lg bg-white ring-1 ring-border"
    >
      <path d={dark} fill="#0a0a0a" />
    </svg>
  );
}
