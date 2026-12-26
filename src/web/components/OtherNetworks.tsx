import React, { useEffect, useRef, useState } from "react";
import { toast } from "@ui-sdk/react/toast";
import type { AccessEntry, AccessState } from "../../shared/access";
import { easiest, joinLine, keyLines, plainest } from "../../shared/key-lines";
import { addAgent, addMachine, askToSignIn, invite, removeAccess } from "../access";
import { errorText } from "../api";
import { haptic } from "../haptics";
import { ago } from "../utils";
import { CodeSnippet } from "./CodeSnippet";
import { SettingFold, SettingGroup, SettingRow } from "./SettingRow";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

interface OtherNetworksProps {
  access: AccessState;
  onRefresh: () => Promise<void>;
}

const quiet = "text-[13px] leading-[18px] text-pretty text-muted-foreground";

/** The board on networks where being there isn't enough: who has a key, and giving somebody one. */
export function OtherNetworks({ access, onRefresh }: OtherNetworksProps) {
  const { you, entries } = access;
  // However they got here works, also when that is a name the board doesn't know of
  const addresses = [...new Set([...(you ? [location.origin] : []), ...access.addresses])];

  if (addresses.length === 0 && entries.length === 0) {
    return (
      <SettingGroup title="Other networks">
        <SettingFold title="Open it to another network" hint="Closed. Only this computer and your tailnet reach it.">
          <div className="flex flex-col gap-3">
            <CodeSnippet title="Run this on the computer Board runs on" code="board network on" />
            <p className={quiet}>
              This is for your home or office network, another VPN, or containers. Everyone from there needs a key,
              which you give out here. This computer and your tailnet stay as they are.
            </p>
          </div>
        </SettingFold>
      </SettingGroup>
    );
  }

  return (
    <SettingGroup title="Other networks">
      {addresses.length > 0 && (
        <>
          <AddAgent addresses={addresses} onAdded={onRefresh} />
          <AddDevice addresses={addresses} entries={entries} onRefresh={onRefresh} />
          <AddMachine addresses={addresses} onAdded={onRefresh} />
        </>
      )}
      <SettingRow
        title="Who has access"
        hint={
          entries.length === 0
            ? "Nobody yet. This computer and your tailnet need no key."
            : addresses.length === 0
              ? "These keys do nothing while the board is closed to other networks."
              : "This computer and your tailnet need no key, so they aren't listed."
        }
      >
        {entries.length > 0 && (
          <ul className="mt-1.5">
            {entries.map((entry) => (
              <Entry key={entry.id} entry={entry} isYou={entry.id === you} onRefresh={onRefresh} />
            ))}
          </ul>
        )}
      </SettingRow>
      {addresses.length > 0 && <Limits addresses={addresses} />}
    </SettingGroup>
  );
}

const kinds = { person: "Device", agent: "Agent", machine: "Machine" };

function Entry({ entry, isYou, onRefresh }: { entry: AccessEntry; isYou: boolean; onRefresh: () => Promise<void> }) {
  const [removing, setRemoving] = useState(false);
  const { name, kind, usedAt, usedFrom, createdAt } = entry;
  const used = usedAt ? `used ${ago(usedAt)} from ${usedFrom}` : `added ${ago(createdAt)}, not used yet`;

  async function remove() {
    haptic("light");
    setRemoving(true);
    try {
      await removeAccess(entry.id);
      if (isYou) return askToSignIn();
      toast(`${name} no longer has access`);
      await onRefresh();
    } catch (err) {
      toast.error("Still has access", { description: errorText(err) });
    }
    setRemoving(false);
  }

  return (
    <li className="flex min-h-14 items-center justify-between gap-4 border-(length:--border-hairline) border-x-0 border-b-0 py-2.5 first:border-t-0">
      <div className="min-w-0">
        <p className="truncate text-[15px] leading-5 text-foreground">{name}</p>
        <p className={`mt-0.5 ${quiet}`}>
          {isYou ? "This device" : kinds[kind]}, {used}
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0"
        disabled={removing}
        aria-label={isYou ? "Sign out of this device" : `Remove ${name}`}
        onClick={() => void remove()}
      >
        {isYou ? "Sign out" : "Remove"}
      </Button>
    </li>
  );
}

type Made = { name: string; key: string };

/** Asks for a name and makes a key with it, which is shown now and never again. */
function AddByName(props: {
  title: string;
  hint: string;
  label: string;
  placeholder: string;
  add: (name: string) => Promise<{ key: string }>;
  onAdded: () => Promise<void>;
  children: (made: Made) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<Made | null>(null);

  async function add(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const { key } = await props.add(name.trim());
      setMade({ name: name.trim(), key });
      setName("");
      await props.onAdded();
    } catch (err) {
      toast.error("Not added", { description: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  function toggle() {
    haptic("light");
    setMade(null);
    setOpen(!open);
  }

  return (
    <SettingRow
      title={props.title}
      hint={props.hint}
      control={
        <Button variant={open ? "outline" : "default"} size="sm" onClick={toggle} aria-expanded={open}>
          {made ? "Done" : open ? "Cancel" : "Add"}
        </Button>
      }
    >
      {open && !made && (
        <form onSubmit={(e) => void add(e)} className="mt-2.5 flex gap-2">
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder={props.placeholder}
            aria-label={props.label}
            autoCapitalize="off"
            autoComplete="off"
          />
          <Button type="submit" disabled={!name.trim() || busy}>
            Make the line
          </Button>
        </form>
      )}
      {made && (
        <div className="mt-3 flex flex-col gap-3.5" role="status">
          {props.children(made)}
        </div>
      )}
    </SettingRow>
  );
}

function AddAgent({ addresses, onAdded }: { addresses: string[]; onAdded: () => Promise<void> }) {
  const [address, setAddress] = useState(() => plainest(addresses));
  return (
    <AddByName
      title="Add an agent"
      hint="Makes one line with a key in it, to paste into any agent on that network."
      label="A name for the agent"
      placeholder="A name for it, like ci or laptop"
      add={addAgent}
      onAdded={onAdded}
    >
      {({ name, key }) => {
        const lines = keyLines(address, key);
        return (
          <>
            <CodeSnippet title={`The line for ${name}`} code={lines.any} />
            <p className={quiet}>
              Copy it now, because the key isn't shown again. With it an agent can do what agents on your tailnet can:
              read the board, post, ask, and start work in T3. It can't answer as you or change settings.
            </p>
            {addresses.length > 1 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[13px] text-muted-foreground">Address in the line</span>
                <Select items={addresses.map((value) => ({ value, label: value }))} value={address} onValueChange={(next) => setAddress(next as string)}>
                  <SelectTrigger className="w-full" aria-label="Address in the line">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {addresses.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <SettingFold title="Connect it as an MCP server" hint="For Claude Code, Codex, Cursor and others.">
              <div className="flex flex-col gap-3.5">
                <CodeSnippet title="Claude Code" code={lines.claude} />
                <CodeSnippet title="Codex" code={lines.codex} />
                <CodeSnippet title="Cursor and others" code={lines.json} />
              </div>
            </SettingFold>
          </>
        );
      }}
    </AddByName>
  );
}

function AddMachine({ addresses, onAdded }: { addresses: string[]; onAdded: () => Promise<void> }) {
  return (
    <AddByName
      title="Add a machine"
      hint="Shows its T3 threads here too. For a computer that isn't on your tailnet."
      label="A name for the machine"
      placeholder="A name for it, like laptop"
      add={addMachine}
      onAdded={onAdded}
    >
      {({ name, key }) => (
        <>
          <CodeSnippet title={`Run this on ${name}, with Board installed there`} code={joinLine(plainest(addresses), key)} />
          <p className={quiet}>
            Copy it now, because the key isn't shown again. It only lets the machine show its threads and take what you
            send to them. An agent there needs a key of its own to use the board.
          </p>
        </>
      )}
    </AddByName>
  );
}

/** A code for one phone or browser. Goes away once it has been used. */
function AddDevice({ addresses, entries, onRefresh }: { addresses: string[]; entries: AccessEntry[]; onRefresh: () => Promise<void> }) {
  const [made, setMade] = useState<{ code: string; until: string } | null>(null);
  const before = useRef(new Set<string>());

  useEffect(() => {
    if (!made) return;
    const timer = setInterval(() => {
      if (Date.parse(made.until) <= Date.now()) setMade(null);
      else void onRefresh();
    }, 3000);
    return () => clearInterval(timer);
  }, [made, onRefresh]);

  useEffect(() => {
    const came = made && entries.find((e) => e.kind === "person" && !before.current.has(e.id));
    if (!came) return;
    setMade(null);
    toast.success(`${came.name} is signed in`);
  }, [made, entries]);

  async function make() {
    haptic("light");
    if (made) return setMade(null);
    try {
      before.current = new Set(entries.map((e) => e.id));
      setMade(await invite());
    } catch (err) {
      toast.error("No code", { description: errorText(err) });
    }
  }

  const url = easiest(addresses);
  const plain = plainest(addresses);
  return (
    <SettingRow
      title="Add a device"
      hint="Signs in a phone or browser, which then stays signed in."
      control={
        <Button variant={made ? "outline" : "default"} size="sm" onClick={() => void make()} aria-expanded={Boolean(made)}>
          {made ? "Done" : "Add"}
        </Button>
      }
    >
      {made && (
        <div role="status" className="mt-3 rounded-lg bg-muted/60 px-3.5 py-3">
          <p className={quiet}>
            On that device, open <span className="font-medium wrap-anywhere text-foreground">{url}</span> and type
          </p>
          <p className="mt-1.5 font-mono text-2xl font-medium tracking-wider text-foreground">{made.code}</p>
          <p className={`mt-1.5 ${quiet}`}>
            Works once, until {new Date(made.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
            {plain !== url && ` If that name doesn't open there, use ${plain}.`}
          </p>
          <CopyButton value={`${url}/signin#code=${made.code}`} variant="outline" size="sm" className="mt-2.5">
            Copy a link instead
          </CopyButton>
        </div>
      )}
    </SettingRow>
  );
}

function Limits({ addresses }: { addresses: string[] }) {
  const secure = addresses.every((url) => url.startsWith("https:"));
  return (
    <SettingFold title="Addresses" hint={secure ? "With your own certificate." : "Not encrypted. Fine on a network you trust."}>
      <ul className="font-mono text-xs leading-relaxed text-foreground">
        {addresses.map((url) => (
          <li key={url} className="wrap-anywhere">
            {url}
          </li>
        ))}
      </ul>
      {!secure && (
        <div className="mt-3 flex flex-col gap-3">
          <p className={quiet}>
            These use plain HTTP, so somebody who can listen in on that network could read along, keys and all. Alerts
            while Board is closed and the saved board for when you are offline also need HTTPS.
          </p>
          <CodeSnippet
            title="With a certificate of your own"
            code="board network on --cert board.pem --cert-key board-key.pem"
          />
        </div>
      )}
    </SettingFold>
  );
}
