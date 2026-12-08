import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useCallback, useState } from "react";

import { pairAgain as pairAgainAtom } from "~/connection/onboarding";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

/** The saved address a new pairing code is exchanged at, or null when there is none. */
export function pairAgainHost(environment: EnvironmentPresentation): string | null {
  const profile = Option.getOrNull(environment.entry.profile);
  return profile !== null && "httpBaseUrl" in profile ? profile.httpBaseUrl : null;
}

/** Pairs a saved environment again with a code; resolves to an error message, or null once paired. */
export function usePairAgain(environmentId: EnvironmentId, label: string) {
  const pairAgain = useAtomCommand(pairAgainAtom, { reportFailure: false });
  return useCallback(
    async (pairingCode: string): Promise<string | null> => {
      const result = await pairAgain({ environmentId, pairingCode });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return "Pairing was interrupted. Try again.";
        const error = squashAtomCommandFailure(result);
        return error instanceof Error ? error.message : "Could not pair again.";
      }
      toastManager.add({
        type: "success",
        title: "Paired Again",
        description: `${label} accepted the new pairing code.`,
      });
      return null;
    },
    [environmentId, label, pairAgain],
  );
}

/** The "Pair Again" button and its dialog, for places outside Settings that show a refused credential. */
export function PairAgainButton({
  environment,
  size = "xs",
  variant = "ghost",
}: {
  readonly environment: EnvironmentPresentation;
  readonly size?: "xs" | "sm";
  readonly variant?: "ghost" | "outline";
}) {
  const [open, setOpen] = useState(false);
  const environmentId = environment.entry.target.environmentId;
  const label = environment.entry.target.label;
  const onPair = usePairAgain(environmentId, label);
  return (
    <>
      <Button type="button" size={size} variant={variant} onClick={() => setOpen(true)}>
        Pair Again
      </Button>
      <PairAgainDialog
        open={open}
        label={label}
        host={pairAgainHost(environment)}
        onOpenChange={setOpen}
        onPair={onPair}
      />
    </>
  );
}

/**
 * A new pairing code for a saved environment whose credential the machine no longer accepts
 * ("The environment credential is invalid"). The address, name and Cloudflare Access token stay,
 * so the owner does not have to remove the environment and type the Access token in again.
 */
export function PairAgainDialog({
  open,
  label,
  host,
  onOpenChange,
  onPair,
}: {
  readonly open: boolean;
  readonly label: string;
  /** The saved address the code is exchanged at, shown so the owner makes the code there. */
  readonly host: string | null;
  readonly onOpenChange: (open: boolean) => void;
  /** Pairs with the code. Resolves to an error message, or null once paired. */
  readonly onPair: (pairingCode: string) => Promise<string | null>;
}) {
  const [pairingCode, setPairingCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);

  const close = (next: boolean) => {
    if (pairing) return;
    if (!next) {
      setPairingCode("");
      setError(null);
    }
    onOpenChange(next);
  };

  const submit = async () => {
    if (pairingCode.trim() === "") {
      setError("Enter a pairing code.");
      return;
    }
    setPairing(true);
    setError(null);
    try {
      const failure = await onPair(pairingCode);
      if (failure !== null) {
        setError(failure);
        return;
      }
      setPairingCode("");
      onOpenChange(false);
    } finally {
      setPairing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Pair {label} Again</DialogTitle>
          <DialogDescription>
            Create a pairing code on {host ? <span className="font-mono">{host}</span> : label}{" "}
            (Settings &gt; Connections &gt; Create pairing link) and enter it here. This device
            keeps the address, name and Cloudflare Access token it already has.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-foreground">Pairing Code</span>
              <Input
                value={pairingCode}
                onChange={(event) => setPairingCode(event.target.value)}
                placeholder="PAIRCODE or pairing link"
                disabled={pairing}
                spellCheck={false}
                autoComplete="off"
                autoFocus
              />
            </label>
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" disabled={pairing} />}>Cancel</DialogClose>
          <Button disabled={pairing} onClick={() => void submit()}>
            {pairing ? "Pairing…" : "Pair Again"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
