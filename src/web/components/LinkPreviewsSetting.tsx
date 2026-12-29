import { SettingSwitch } from "./SettingRow";

interface LinkPreviewsSettingProps {
  /** Undefined with a board that can't do it yet. */
  on: boolean | undefined;
  onChange: (on: boolean) => void;
  /** Where those that show are made up. */
  demo?: boolean;
}

const ON =
  "Board opens a public page once, when an agent posts it, for its title and picture. The site then sees the address the agent chose. For GitHub links it asks GitHub.";
const OFF = "Links in updates show only their address, and Board opens nothing.";
const ON_IN_DEMO =
  "The ones here are made up, and the demo opens no page. Your own Board opens a public one once, when an agent posts it, for its title and picture.";

/** Whether Board finds out what is behind the links in updates. */
export function LinkPreviewsSetting({ on, onChange, demo }: LinkPreviewsSettingProps) {
  if (on === undefined) return null;
  return (
    <SettingSwitch
      title="Link previews"
      hint={on ? (demo ? ON_IN_DEMO : ON) : OFF}
      checked={on}
      onChange={onChange}
    />
  );
}
