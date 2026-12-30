import type { AccessState } from "../../shared/access";
import { addressOf, isOnlyHere, useAccess } from "../access";
import { OnlyHere } from "./OnlyHere";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";

interface FirstScreenProps {
  boardUrl: string;
  onConnect: () => void;
}

/** A board that nobody has used yet. */
export function FirstScreen(props: FirstScreenProps) {
  const { access } = useAccess();
  return <Ready {...props} access={access} />;
}

export function Ready({ boardUrl, access, onConnect }: FirstScreenProps & { access: AccessState | null }) {
  const here = isOnlyHere(addressOf(boardUrl));
  // It says so on this computer too when it is open to another network
  const keyed = access !== null && (access.you !== null || (here && access.addresses.length > 0));
  return (
    <Empty variant="outline">
      <EmptyHeader>
        <EmptyTitle>Board is ready</EmptyTitle>
        <EmptyDescription>
          Point any agent on {keyed ? "your network" : here ? "this computer" : "your tailnet"} at it, and updates, active
          T3 threads and decisions needing your input appear here live.
        </EmptyDescription>
        {here && !keyed && (
          <EmptyDescription className="mt-2">
            <OnlyHere orElse="or see Settings, Advanced, Other networks." />
          </EmptyDescription>
        )}
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" onClick={onConnect}>
          Connect an agent
        </Button>
      </EmptyContent>
    </Empty>
  );
}
