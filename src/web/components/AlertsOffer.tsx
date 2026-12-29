import React, { useState } from "react";
import { alertsWay } from "../push";
import { useAnimateLayout } from "./BoardMotion";
import { settingNote } from "./SettingRow";
import { Button } from "./ui/button";

interface AlertsOfferProps {
  through: string | null;
  demo: boolean;
  /** Yes brings up iOS's own question. */
  onAnswer: (yes: boolean) => Promise<void>;
}

/** Asks in the iPhone app before iOS does, which only asks once. It shows when there is something to notify you of. */
export function AlertsOffer({ through, demo, onAnswer }: AlertsOfferProps) {
  const animateLayout = useAnimateLayout();
  const [asking, setAsking] = useState(false);
  return (
    <section data-motion="alerts-offer" aria-label="Notifications" className="mb-3 rounded-xl bg-muted/60 px-3 pt-2.5 pb-3">
      <p className="text-[15px] leading-5 font-medium text-foreground">Get a notification when an agent needs you?</p>
      <p className={`${settingNote} mt-0.5`}>
        {demo ? "In the demo, one arrives a few seconds after you leave the app." : alertsWay(through)}
      </p>
      <div className="mt-2.5 flex gap-2">
        <Button
          size="sm"
          disabled={asking}
          onClick={() => {
            setAsking(true);
            void onAnswer(true).finally(() => setAsking(false));
          }}
        >
          Turn on
        </Button>
        <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={asking} onClick={() => animateLayout(() => void onAnswer(false))}>
          Not now
        </Button>
      </div>
    </section>
  );
}
