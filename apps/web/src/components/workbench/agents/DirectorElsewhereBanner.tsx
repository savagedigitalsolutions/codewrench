import { Alert, AlertDescription } from "../../ui/alert";
import { Button } from "../../ui/button";

/** Shown when the Agents tab is on an environment without the Director and another one runs it. */
export function DirectorElsewhereBanner(props: {
  readonly directorLabel: string;
  readonly currentLabel: string;
  readonly onSwitch: () => void;
}) {
  return (
    <Alert variant="info" className="mb-4" data-wb-director-elsewhere="">
      <AlertDescription>
        <div className="flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1">
            The Director runs on {props.directorLabel}. You are looking at {props.currentLabel}.
          </span>
          <Button size="sm" variant="outline" onClick={props.onSwitch}>
            Switch
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
