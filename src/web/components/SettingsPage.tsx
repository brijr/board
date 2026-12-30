import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "cn";
import type { DevicesState } from "../../shared/devices";
import { setupPrompt } from "../../shared/prompt";
import type { BoardSettings, BoardState } from "../../shared/types";
import { addressOf, isOnlyHere, useAccess } from "../access";
import { changeSettings, errorText } from "../api";
import { useDevices } from "../device";
import { haptic } from "../haptics";
import { say } from "../notices";
import { inApp, tellApp } from "../native";
import { SETTINGS_PAGES, type SettingsPageId } from "../pages";
import { alertsWay } from "../push";
import { readTheme, setTheme, type Theme } from "../theme";
import { Advanced, ByHand } from "./Advanced";
import { AlwaysYes } from "./AlwaysYes";
import { Computers, isAllowed, ranOut } from "./Computers";
import { AboutDemo, DemoNote } from "./Demo";
import { OtherNetworks } from "./OtherNetworks";
import { PageTitle } from "./PageTitle";
import { QuietHours } from "./QuietHours";
import { SettingChoice, SettingGroup, SettingLink, SettingRow, SettingSwitch, settingNote } from "./SettingRow";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import { Kbd } from "./ui/kbd";
import { Webhooks } from "./Webhooks";
import { YourDevices } from "./YourDevices";

export interface TestHint {
  text: string;
  failed?: boolean;
}

export interface SettingsPageProps {
  state: BoardState;
  version: string;
  /** The pages open over the first one, the one that shows last. */
  path: readonly SettingsPageId[];
  onOpen: (id: SettingsPageId) => void;
  /** Back to what the page that shows was opened from. */
  onUp: () => void;
  onBack: () => void;
  onRefresh: () => Promise<unknown>;
  onShortcuts: () => void;
  alertsEnabled: boolean;
  /** Why they aren't all they could be. */
  alertsHint: string;
  onToggleAlerts: () => void;
  /** Alerts reach this device while Board is closed. */
  pushOn: boolean;
  /** The service they go through on their way to the iPhone app, if any. */
  alertsThrough: string | null;
  /** How the last test went. */
  testHint: TestHint | null;
  onTestAlert: () => void;
  showsQuestion: boolean;
  onToggleQuestion: (on: boolean) => void;
}

const THEMES: Array<{ id: Theme; label: string }> = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

function ThemePicker() {
  const [theme, pick] = useState(readTheme);
  return (
    <div role="radiogroup" aria-label="Appearance" className="flex rounded-[10px] bg-muted p-0.5 select-none">
      {THEMES.map(({ id, label }) => (
        <label
          key={id}
          className={cn(
            "relative flex h-8 cursor-pointer items-center rounded-lg px-3 text-[13px] font-medium transition-colors duration-(--duration-state) has-focus-visible:ring-3 has-focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1.5",
            theme === id
              ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.1)] dark:bg-foreground/15"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <input
            type="radio"
            name="theme"
            className="sr-only"
            checked={theme === id}
            onChange={() => {
              haptic("light");
              pick(id);
              setTheme(id);
            }}
          />
          {label}
        </label>
      ))}
    </div>
  );
}

/** Whether this is an iPhone that could have the app, on a board that can reach it. */
function useOffersApp(): boolean {
  const [offers, setOffers] = useState(false);
  useEffect(() => {
    if (inApp() || !/iPhone/.test(navigator.userAgent)) return;
    fetch("/api/push", { cache: "no-store" })
      .then((res) => res.json())
      .then(({ app }: { app?: boolean }) => setOffers(app === true))
      .catch(() => {});
  }, []);
  return offers;
}

/**
 * Settings, and the pages inside it. Those under the one that shows stay as they are, out of sight, so going
 * back finds everything in its place.
 */
export function SettingsPage(props: SettingsPageProps) {
  const { state, version, path, onOpen, onUp, onBack, onRefresh } = props;
  const boardUrl = addressOf(state.boardUrl);
  const prompt = setupPrompt(boardUrl);
  const hooks = state.hooks ?? [];
  const refresh = () => void onRefresh();
  const offersApp = useOffersApp();
  const { access, refresh: refreshAccess } = useAccess();
  const { devices, refresh: refreshDevices } = useDevices(state.confirm, !state.demo);
  // From another network the lines without a key don't work
  const needsKey = Boolean(access?.you);
  const onlyHere = isOnlyHere(boardUrl);
  // Another computer gets in from another network then, if at all
  const joinUrl = needsKey || (onlyHere && access?.addresses.length) ? null : boardUrl;

  // Moves at once, and back if Board didn't take it
  const [picked, setPicked] = useState<Partial<BoardSettings>>({});
  async function change(pick: Partial<BoardSettings>) {
    setPicked(pick);
    try {
      await changeSettings(pick);
      await onRefresh();
    } catch (err) {
      say(`That didn't change. ${errorText(err)}`, true);
    } finally {
      setPicked({});
    }
  }
  const settings: Partial<BoardSettings> = { ...state.settings, ...picked };
  const computers = { nodes: state.nodes, whenBusy: settings.whenBusy };

  const pages: Record<SettingsPageId, React.ReactNode> = {
    notifications: (
      <>
        <Notifications {...props} />
        {settings.quietHours && (
          <QuietHours hours={settings.quietHours} onChange={(quietHours) => void change({ quietHours })} />
        )}
      </>
    ),
    busy: <WhenBusy {...computers} onChange={(whenBusy) => void change({ whenBusy })} onOpen={onOpen} />,
    approvals: <AlwaysYes rules={state.alwaysYes ?? []} onRefresh={refresh} />,
    devices: devices && <YourDevices devices={devices} onRefresh={refreshDevices} />,
    computers: (
      <Computers {...computers} joinUrl={joinUrl} onlyHere={onlyHere} onRefresh={onRefresh} onOpen={onOpen} />
    ),
    advanced: (
      <Advanced
        hooks={hooks}
        access={access}
        byHand={!needsKey}
        linkPreviews={settings.linkPreviews}
        onLinkPreviews={(linkPreviews) => void change({ linkPreviews })}
        demo={state.demo === true}
        offersApp={offersApp}
        version={version}
        onOpen={onOpen}
      />
    ),
    hooks: <Webhooks hooks={hooks} onRefresh={refresh} />,
    manual: <ByHand prompt={prompt} boardUrl={boardUrl} />,
    networks: access && <OtherNetworks access={access} onlyHere={onlyHere} onRefresh={refreshAccess} />,
    ...(state.demo && inDemo(props)),
  };

  const root = useRef<HTMLDivElement>(null);
  useFocusOnPage(root, path);

  return (
    <div ref={root}>
      {[null, ...path].map((id, level) => {
        const under = path[level - 2];
        return (
          <Level key={`${level} ${id}`} covered={level < path.length}>
            {id ? (
              <PageTitle tabIndex={-1} className="outline-none" onBack={onUp} from={under ? SETTINGS_PAGES[under] : "Settings"}>
                {SETTINGS_PAGES[id]}
              </PageTitle>
            ) : (
              <PageTitle onBack={onBack}>Settings</PageTitle>
            )}
            {id ? (
              pages[id]
            ) : (
              <FirstPage {...props} devices={devices} settings={settings} prompt={needsKey ? null : prompt} onChange={(pick) => void change(pick)} />
            )}
          </Level>
        );
      })}
    </div>
  );
}

/** What the pages say on a board of made-up agents, where there is nothing to set up. */
const inDemo = (props: SettingsPageProps): Partial<Record<SettingsPageId, React.ReactNode>> => ({
  // The iPhone app shows them by itself, at any time of day
  notifications: inApp() ? (
    <>
      <Notifications {...props} />
      <DemoNote>
        Quiet hours aren't in the demo. On your own Board, only what is urgent reaches you at night, and the rest comes in
        one notification in the morning.
      </DemoNote>
    </>
  ) : (
    <DemoNote>
      Not in the demo. On your own Board, questions reach this device even when Board is closed. With quiet hours, only what
      is urgent does so at night, and the rest comes in the morning.
    </DemoNote>
  ),
  computers: (
    <>
      <Computers nodes={props.state.nodes} whenBusy={undefined} joinUrl={undefined} onRefresh={props.onRefresh} onOpen={props.onOpen} />
      <DemoNote>
        This one is made up. On your own Board you add a computer by running one line on it. Its T3 threads then show here
        too, and you can answer them.
      </DemoNote>
    </>
  ),
  hooks: (
    <DemoNote>Not in the demo. On your own Board, a web hook wakes an agent that doesn't run in T3 by calling a URL you give it.</DemoNote>
  ),
  manual: <DemoNote>Not in the demo. On your own Board, this has the lines to paste into Claude Code and other agents.</DemoNote>,
  networks: (
    <DemoNote>
      Not in the demo. Your own Board only answers its own computer and your tailnet. Here you can open it to your home or
      office network too, with a key for everyone from there.
    </DemoNote>
  ),
});

/** One page of the pile. It comes in from the side only the first time it shows, not when it is gone back to. */
function Level({ covered, children }: { covered: boolean; children: React.ReactNode }) {
  const [isNew, setIsNew] = useState(!covered);
  useEffect(() => {
    if (covered) setIsNew(false);
  }, [covered]);
  return (
    <div data-level="" hidden={covered} className={cn("pb-4", isNew && "board-view-in")}>
      {children}
    </div>
  );
}

/** Goes to the name of a page that opens, and back to the row that opened it, for the keyboard and a screen reader. */
function useFocusOnPage(root: React.RefObject<HTMLElement | null>, path: readonly SettingsPageId[]) {
  const last = useRef(path);
  const byKey = useRef(false);
  useEffect(() => {
    const onKey = () => (byKey.current = true);
    const onTap = () => (byKey.current = false);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onTap, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onTap, true);
    };
  }, []);
  useLayoutEffect(() => {
    const from = last.current;
    last.current = path;
    if (from === path) return;
    const shown = root.current?.querySelector("[data-level]:not([hidden])");
    const opened = from[path.length];
    const row = opened && shown?.querySelector<HTMLElement>(`[data-opens="${opened}"]`);
    const options = { preventScroll: true, focusVisible: byKey.current };
    (row || shown?.querySelector<HTMLElement>("h1[tabindex]"))?.focus(options);
  }, [root, path]);
}

interface FirstPageProps extends SettingsPageProps {
  /** Null on a board that doesn't say. */
  devices: DevicesState | null;
  settings: Partial<BoardSettings>;
  /** The line for an agent, or null where one needs a key. */
  prompt: string | null;
  onChange: (pick: Partial<BoardSettings>) => void;
}

function FirstPage({ state, devices, settings, prompt, onChange, onOpen, onShortcuts, alertsEnabled }: FirstPageProps) {
  const { agentsWake, whenBusy } = settings;
  const { nodes } = state;
  const online = nodes.filter((n) => n.online).length;
  const always = state.alwaysYes?.length ?? 0;
  const known = devices?.devices.filter((d) => !d.off).length ?? 0;
  // Only while it makes a difference
  const over = whenBusy === "now" ? nodes.filter(ranOut) : [];
  const waitsForYou = whenBusy === "now" && over.length === 0 && !nodes.some(isAllowed);

  return (
    <>
      {state.demo && <AboutDemo />}
      <SettingGroup title="This device">
        <SettingLink to="notifications" value={alertsEnabled ? "On" : "Off"} onOpen={onOpen} />
        <SettingRow title="Appearance" className="py-2" control={<ThemePicker />} />
        {inApp() && (
          <SettingRow
            title="Address"
            // The app has one of its own on the demo, which says nothing to you
            hint={state.demo ? "The demo" : window.location.host}
            className="py-2"
            control={
              <Button variant="outline" size="sm" onClick={() => tellApp("change-board")}>
                Change
              </Button>
            }
          />
        )}
        <SettingRow
          title="Keyboard shortcuts"
          className="py-2 pointer-coarse:hidden"
          control={
            <Button variant="outline" size="sm" onClick={onShortcuts}>
              Show
              <Kbd aria-hidden="true">?</Kbd>
            </Button>
          }
        />
      </SettingGroup>

      <SettingGroup title="Agents">
        {state.demo ? (
          <SettingRow title="Connect an agent" hint="Not in the demo. On your own Board you paste one line into any agent." />
        ) : prompt ? (
          <SettingRow
            title="Connect an agent"
            hint="Copies one line to paste into any agent."
            control={
              <CopyButton value={prompt} variant="default" size="sm" aria-label="Copy the setup line">
                Copy
              </CopyButton>
            }
          />
        ) : (
          <SettingLink to="networks" title="Connect an agent" onOpen={onOpen} />
        )}
        {whenBusy && nodes.some((n) => n.signIn) && (
          <SettingLink
            to="busy"
            value={whenBusy === "now" ? "Tell it right away" : "Wait"}
            hint={waitsForYou && "Starts once you allow a computer."}
            needsYou
            onOpen={onOpen}
          />
        )}
        {agentsWake !== undefined && (
          <SettingSwitch
            title="Agents can wake each other"
            hint={
              agentsWake
                ? "Work, a reply or something it waits for starts it."
                : "Work and replies wait until that agent next reads the board. Only what you send still wakes it."
            }
            checked={agentsWake}
            onChange={(on) => onChange({ agentsWake: on })}
          />
        )}
        <SettingLink to="approvals" value={always > 0 ? `${always} always yes` : "Always ask"} onOpen={onOpen} />
      </SettingGroup>

      <SettingGroup>
        {devices && (
          <SettingLink to="devices" value={!devices.you && known > 0 ? "Confirm this browser" : String(known || "None yet")} onOpen={onOpen} />
        )}
        <SettingLink
          to="computers"
          value={nodes.length === 0 ? "None yet" : online > 0 ? `${online} online` : "All asleep"}
          hint={over.length > 0 && `Allow ${over.length === 1 ? over[0]!.host : `${over.length} of them`} again.`}
          needsYou
          onOpen={onOpen}
        />
        <SettingLink to="advanced" onOpen={onOpen} />
      </SettingGroup>
    </>
  );
}

function Notifications({
  alertsEnabled,
  alertsHint,
  onToggleAlerts,
  pushOn,
  alertsThrough,
  testHint,
  onTestAlert,
  showsQuestion,
  onToggleQuestion,
}: SettingsPageProps) {
  return (
    <SettingGroup>
      <SettingSwitch
        title="Allow notifications"
        hint={
          alertsHint ||
          (pushOn
            ? "Questions reach you here, even when Board is closed."
            : alertsEnabled
              ? "They only come while Board is open."
              : "Get one when an agent needs you.")
        }
        needsYou={alertsHint !== ""}
        checked={alertsEnabled}
        onChange={onToggleAlerts}
      />
      {alertsEnabled && (
        <SettingSwitch
          title="Show the question"
          hint={
            showsQuestion
              ? "Anyone who sees your lock screen can read it."
              : "They only say which project and topic it is about."
          }
          checked={showsQuestion}
          onChange={onToggleQuestion}
        />
      )}
      {pushOn && (
        <SettingRow
          title="Send a test"
          hint={<span role="status">{testHint?.text ?? "See what one looks like on this device."}</span>}
          needsYou={testHint?.failed}
          control={
            <Button variant="outline" size="sm" aria-label="Send a test" onClick={onTestAlert}>
              Send
            </Button>
          }
        />
      )}
      {alertsThrough && (
        <p className={cn(settingNote, "mt-3")}>{alertsWay(alertsThrough)}</p>
      )}
    </SettingGroup>
  );
}

interface WhenBusyProps extends Pick<BoardState, "nodes"> {
  whenBusy: BoardSettings["whenBusy"] | undefined;
  onChange: (whenBusy: BoardSettings["whenBusy"]) => void;
  onOpen: (id: SettingsPageId) => void;
}

function WhenBusy({ nodes, whenBusy, onChange, onOpen }: WhenBusyProps) {
  if (!whenBusy) return null;
  const allowed = nodes.filter(isAllowed).length;
  return (
    <>
      <SettingGroup>
        <SettingChoice
          title={SETTINGS_PAGES.busy}
          options={[
            { id: "wait", label: "Wait until it finishes", hint: "What you write is the next thing it does." },
            {
              id: "now",
              label: "Tell it right away",
              hint: "It reads what you write while it works. One that can't gets it when it finishes.",
            },
          ]}
          value={whenBusy}
          onChange={onChange}
        />
      </SettingGroup>
      {/* Also with the other choice, so what you allowed can always be taken back */}
      {(whenBusy === "now" || nodes.some((n) => n.signIn && n.signIn.state !== "off")) && (
        <SettingGroup title="Where that works">
          <SettingLink
            to="computers"
            value={allowed > 0 ? `${allowed} allowed` : "None allowed"}
            hint={
              allowed > 0
                ? "Only on computers you allow. Elsewhere it waits."
                : "Only on computers you allow. Until you do, it waits everywhere."
            }
            needsYou={whenBusy === "now" && allowed === 0}
            onOpen={onOpen}
          />
        </SettingGroup>
      )}
    </>
  );
}
