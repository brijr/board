import React, { useState } from "react";
import { cn } from "cn";
import { deviceLabel, type DevicesState, type KnownDevice } from "../../shared/devices";
import { errorText, post } from "../api";
import { confirmBrowser } from "../device";
import { haptic } from "../haptics";
import { say } from "../notices";
import { ago } from "../utils";
import { SettingGroup, settingLine, settingNote, SettingRow } from "./SettingRow";
import { Button } from "./ui/button";

/** Which phones and browsers Board takes for the human, and the way to add or remove one. */
export function YourDevices({ devices: { you, confirmOn, devices }, onRefresh }: { devices: DevicesState; onRefresh: () => Promise<void> }) {
  // One from another network has a key, and is on the page about those
  const elsewhere = you !== null && !devices.some((d) => d.id === you.id);
  return (
    <>
      <p className={cn(settingNote, "mt-5")}>
        Board knows it’s you on these. An iPhone or iPad on your Tailscale account counts by itself. A browser counts once
        you confirm it.
      </p>
      {!you && (
        <SettingGroup>
          <SettingRow
            title="This browser"
            hint={confirmOn ? `Doesn’t count yet. Confirm it on ${confirmOn}, once.` : "Doesn’t count yet."}
            control={
              <Button size="sm" onClick={() => void confirmBrowser().then(onRefresh)}>
                Confirm
              </Button>
            }
          />
        </SettingGroup>
      )}
      {elsewhere && <p className={cn(settingNote, "mt-3")}>This device signed in with a code. It’s under Other networks.</p>}
      {devices.length > 0 && (
        <SettingGroup>
          <ul>
            {devices.map((device) => (
              <Device key={device.id} device={device} isYou={device.id === you?.id} onRefresh={onRefresh} />
            ))}
          </ul>
        </SettingGroup>
      )}
    </>
  );
}

function Device({ device, isYou, onRefresh }: { device: KnownDevice; isYou: boolean; onRefresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const { id, off, createdAt, usedAt } = device;
  const label = deviceLabel(device);
  const status = off ? "Removed, so it doesn’t count" : isYou ? "This device" : usedAt ? `Used ${ago(usedAt)}` : `Added ${ago(createdAt)}`;

  async function change() {
    haptic("light");
    setBusy(true);
    try {
      await post(`/api/devices/${off ? "restore" : "remove"}`, { id }, "Couldn't change that");
      say(off ? `${label} counts again` : `${label} no longer counts as you`);
      await onRefresh();
    } catch (err) {
      say(`Nothing changed. ${errorText(err)}`, true);
    }
    setBusy(false);
  }

  return (
    <li className={cn(settingLine, "flex min-h-14 items-center justify-between gap-4 py-2.5")}>
      <div className="min-w-0">
        <p className={cn("truncate text-[15px] leading-5 font-medium", off ? "text-muted-foreground" : "text-foreground")}>{label}</p>
        <p className={cn(settingNote, "mt-0.5")}>{status}</p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0"
        disabled={busy}
        aria-label={off ? `Count ${label} again` : `Remove ${label}`}
        onClick={() => void change()}
      >
        {off ? "Count again" : "Remove"}
      </Button>
    </li>
  );
}
