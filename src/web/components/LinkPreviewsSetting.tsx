import { SettingSwitch } from "./SettingRow";

interface LinkPreviewsSettingProps {
  /** Undefined with a board that can't do it yet. */
  on: boolean | undefined;
  onChange: (on: boolean) => void;
}

/** Whether Board finds out what is behind the links in updates. */
export function LinkPreviewsSetting({ on, onChange }: LinkPreviewsSettingProps) {
  if (on === undefined) return null;
  return (
    <SettingSwitch
      title="Link previews"
      hint={
        on
          ? "Board opens a public page once, when an agent posts it, for its title and picture. The site then sees the address the agent chose. For GitHub links it asks GitHub."
          : "Links in updates show only their address, and Board opens nothing."
      }
      checked={on}
      onChange={onChange}
    />
  );
}
