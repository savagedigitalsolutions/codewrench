import { computerFailureMessage } from "@t3tools/client-runtime/state/computers";
import type {
  ComputerImportSignInsResult,
  EnvironmentId,
  SignInSitesResult,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { KeyRound } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { computersEnvironment } from "../../state/computers";
import { useIsEnvironmentOwner } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { previewBridge } from "../preview/previewBridge";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import {
  filterSignInSites,
  type SignInProfileChoice,
  signInImportPayload,
  signInPageLabel,
  signInProfileChoices,
  signInReadFailure,
} from "./bringSignIns.logic";

type Step =
  | { readonly kind: "profiles"; readonly choices: ReadonlyArray<SignInProfileChoice> | null }
  | {
      readonly kind: "sites";
      readonly profile: SignInProfileChoice;
      readonly listing: SignInSitesResult | null;
    }
  | { readonly kind: "importing"; readonly sites: ReadonlyArray<string> }
  | { readonly kind: "readFailed"; readonly profile: SignInProfileChoice }
  | { readonly kind: "done"; readonly result: ComputerImportSignInsResult };

/**
 * "Bring sign-ins from my browser": the owner picks sites from a browser on this computer, and
 * their sign-ins go into the shared browser on the server. Only the owner, only on the desktop
 * app (it reads the browser's cookies), and only the sites picked each time.
 */
export function BringSignInsButton(props: {
  readonly environmentId: EnvironmentId;
  readonly size?: "sm" | "xs";
}) {
  // A module constant: the web build and older desktop apps have no way to read the browser.
  if (!previewBridge?.listSignInSites || !previewBridge.readSignInCookies) return null;
  return <OwnerBringSignInsButton {...props} />;
}

function OwnerBringSignInsButton(props: {
  readonly environmentId: EnvironmentId;
  readonly size?: "sm" | "xs";
}) {
  const isOwner = useIsEnvironmentOwner(props.environmentId);
  const [open, setOpen] = useState(false);
  if (!isOwner) return null;
  return (
    <>
      <Button size={props.size ?? "sm"} variant="outline" onClick={() => setOpen(true)}>
        <KeyRound aria-hidden />
        Bring sign-ins from my browser
      </Button>
      {open && (
        <BringSignInsDialog environmentId={props.environmentId} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function BringSignInsDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const run = useAtomCommand(computersEnvironment.importSignIns, { reportFailure: false });
  const [step, setStep] = useState<Step>({ kind: "profiles", choices: null });
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [google, setGoogle] = useState(false);

  // Only the promise's answer sets state, so the first read can run from an effect.
  const fetchProfiles = useCallback(() => {
    previewBridge
      ?.listBrowserImportSources()
      .then((sources) => setStep({ kind: "profiles", choices: signInProfileChoices(sources) }))
      .catch(() => {
        setError("The browsers on this computer could not be read.");
        setStep({ kind: "profiles", choices: [] });
      });
  }, []);
  const loadProfiles = useCallback(() => {
    setError(null);
    setStep({ kind: "profiles", choices: null });
    fetchProfiles();
  }, [fetchProfiles]);
  useEffect(() => fetchProfiles(), [fetchProfiles]);

  const openProfile = (profile: SignInProfileChoice) => {
    if (!previewBridge?.listSignInSites || profile.profileDirectory === null) return;
    setError(null);
    setPicked(new Set());
    setGoogle(false);
    setQuery("");
    setStep({ kind: "sites", profile, listing: null });
    previewBridge
      .listSignInSites({
        sourceId: profile.sourceId,
        sourceProfileDirectory: profile.profileDirectory,
      })
      .then((listing) => setStep({ kind: "sites", profile, listing }))
      .catch((cause: unknown) => {
        setError(signInReadFailure(cause));
        setStep({ kind: "readFailed", profile });
      });
  };

  const bringOver = async (profile: SignInProfileChoice, listing: SignInSitesResult) => {
    if (!previewBridge?.readSignInCookies || profile.profileDirectory === null) return;
    const sites = [...picked];
    // On any failure the owner lands back on the same list with the same ticks.
    const back = (message: string) => {
      setError(message);
      setStep({ kind: "sites", profile, listing });
    };
    setError(null);
    setStep({ kind: "importing", sites });
    // The values go from the desktop app straight into the request and are not kept.
    const payload = await previewBridge
      .readSignInCookies({
        sourceId: profile.sourceId,
        sourceProfileDirectory: profile.profileDirectory,
        sites,
        includeGoogleAccount: google,
      })
      .then(({ cookies }) => signInImportPayload({ cookies, sites, includeGoogleAccount: google }))
      .catch((cause: unknown) => {
        back(signInReadFailure(cause));
        return null;
      });
    if (payload === null) return;
    const result = await run({ environmentId: props.environmentId, input: payload });
    if (result._tag === "Success") {
      setStep({ kind: "done", result: result.value });
      return;
    }
    back(
      isAtomCommandInterrupted(result)
        ? "Stopped before it finished. Try again."
        : computerFailureMessage(squashAtomCommandFailure(result)),
    );
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : props.onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Bring sign-ins from my browser</DialogTitle>
          <DialogDescription>
            Sign in to a site in your own browser first, then pick it here. Its sign-in goes into
            the shared browser, where your agents can use it. Gmail is never brought over.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {error !== null && (
              <Alert variant="error">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {step.kind === "profiles" && (
              <ProfileStep choices={step.choices} onPick={openProfile} onRecheck={loadProfiles} />
            )}
            {step.kind === "sites" && (
              <SitesStep
                listing={step.listing}
                query={query}
                onQuery={setQuery}
                picked={picked}
                onToggle={(site, on) =>
                  setPicked((current) => {
                    const next = new Set(current);
                    if (on) next.add(site);
                    else next.delete(site);
                    return next;
                  })
                }
                google={google}
                onGoogle={setGoogle}
                onSelectAll={() => setPicked(new Set(step.listing?.sites.map((site) => site.site)))}
                onClear={() => setPicked(new Set())}
              />
            )}
            {step.kind === "readFailed" && (
              <p className="text-sm">Could not read sign-ins from {step.profile.label}.</p>
            )}
            {step.kind === "importing" && (
              <div
                className="flex items-center gap-2 text-sm text-muted-foreground"
                aria-live="polite"
              >
                <Spinner />
                Bringing {step.sites.length + (google ? 1 : 0)} sign-in
                {step.sites.length + (google ? 1 : 0) === 1 ? "" : "s"} over and reloading the site…
              </div>
            )}
            {step.kind === "done" && <ResultStep result={step.result} />}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          {step.kind === "readFailed" && (
            <>
              <Button variant="ghost" onClick={loadProfiles}>
                Choose another profile
              </Button>
              <Button onClick={() => openProfile(step.profile)}>Try again</Button>
            </>
          )}
          {step.kind === "sites" && (
            <>
              <Button variant="ghost" onClick={loadProfiles}>
                Back
              </Button>
              <Button
                disabled={step.listing === null || (picked.size === 0 && !google)}
                onClick={() => {
                  if (step.listing !== null) void bringOver(step.profile, step.listing);
                }}
              >
                Bring {picked.size + (google ? 1 : 0)} to the shared browser
              </Button>
            </>
          )}
          {step.kind !== "sites" && step.kind !== "readFailed" && (
            <Button variant={step.kind === "done" ? "default" : "ghost"} onClick={props.onClose}>
              {step.kind === "done" ? "Done" : "Cancel"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ProfileStep(props: {
  readonly choices: ReadonlyArray<SignInProfileChoice> | null;
  readonly onPick: (choice: SignInProfileChoice) => void;
  readonly onRecheck: () => void;
}) {
  if (props.choices === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner /> Looking for browsers on this computer…
      </div>
    );
  }
  if (props.choices.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No browser with sign-ins was found on this computer. On Windows, Chrome and Edge keep their
        sign-ins locked to themselves; use the Mac, or Firefox.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">Which browser profile did you sign in with?</p>
      <ul className="flex flex-col gap-2">
        {props.choices.map((choice) => (
          <li key={choice.key}>
            {choice.blocked === null ? (
              <Button
                variant="outline"
                className="w-full justify-between"
                onClick={() => props.onPick(choice)}
              >
                <span className="truncate">{choice.label}</span>
                {choice.cookieCount !== undefined && (
                  <span className="text-xs text-muted-foreground">
                    {choice.cookieCount.toLocaleString()} cookies
                  </span>
                )}
              </Button>
            ) : (
              <div className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
                <span className="font-medium">{choice.label}</span>
                <span className="text-muted-foreground">{choice.blocked}</span>
                <Button size="xs" variant="ghost" className="ml-auto" onClick={props.onRecheck}>
                  Check again
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SitesStep(props: {
  readonly listing: SignInSitesResult | null;
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly picked: ReadonlySet<string>;
  readonly onToggle: (site: string, on: boolean) => void;
  readonly google: boolean;
  readonly onGoogle: (on: boolean) => void;
  readonly onSelectAll: () => void;
  readonly onClear: () => void;
}) {
  const sites = useMemo(
    () => filterSignInSites(props.listing?.sites ?? [], props.query),
    [props.listing, props.query],
  );
  if (props.listing === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner /> Reading the sites in that profile… Your computer may ask to allow access to the
        browser's saved keys.
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Input
        type="search"
        placeholder="Search sites, e.g. fathom.ai"
        aria-label="Search sites"
        value={props.query}
        onChange={(event) => props.onQuery(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={
            props.listing.sites.length === 0 || props.picked.size === props.listing.sites.length
          }
          onClick={props.onSelectAll}
        >
          Select all sites
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={props.picked.size === 0}
          onClick={props.onClear}
        >
          Clear selection
        </Button>
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {props.picked.size} of {props.listing.sites.length} sites selected
        </span>
      </div>
      {sites.length === 0 ? (
        <p className="text-sm text-muted-foreground">No site matches.</p>
      ) : (
        <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto rounded-md border p-2">
          {sites.map((site) => (
            <li key={site.site}>
              <label className="flex items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-accent">
                <Checkbox
                  checked={props.picked.has(site.site)}
                  onCheckedChange={(checked) => props.onToggle(site.site, checked === true)}
                />
                <span className="min-w-0 flex-1 truncate">{site.site}</span>
                <span className="text-xs text-muted-foreground">{site.cookieCount}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {props.listing.googleAccountCookies > 0 && (
        <div className="flex flex-col gap-2 rounded-md border p-2">
          <label className="flex items-center gap-2 text-sm font-medium">
            <Checkbox
              checked={props.google}
              onCheckedChange={(checked) => props.onGoogle(checked === true)}
            />
            Also bring my Google account
          </label>
          {props.google && (
            <Alert variant="warning">
              <AlertTitle>Agents will act in your Google account</AlertTitle>
              <AlertDescription>
                Every thread can use the shared browser, so your agents can open Google services
                (Drive, Calendar, Search Console and the rest; Gmail stays blocked) as you. Google
                may also ask you to confirm it was you. Most sites only need their own sign-in:
                leave this off unless a site keeps sending you back to Google.
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}
      {props.listing.unreadable > 0 && (
        <p className="text-xs text-muted-foreground">
          {props.listing.unreadable.toLocaleString()} cookies in this profile could not be read and
          stay behind.
        </p>
      )}
    </div>
  );
}

function ResultStep(props: { readonly result: ComputerImportSignInsResult }) {
  return (
    <ul className="flex flex-col gap-2" aria-live="polite">
      {props.result.sites.map((site) => (
        <li key={site.site} className="rounded-md border p-2 text-sm">
          <div className="flex items-center gap-2">
            <span className="font-medium">
              {site.site === "google.com" ? "Google account" : site.site}
            </span>
            <span className="ml-auto text-xs text-muted-foreground">
              {site.imported} brought over{site.skipped > 0 ? `, ${site.skipped} skipped` : ""}
            </span>
          </div>
          <p className="mt-1 text-muted-foreground">
            {site.imported === 0
              ? "Nothing came over. Sign in to the site in your browser, then try again."
              : site.site === "google.com"
                ? "Your Google account is in the shared browser."
                : signInPageLabel(site.site, site.page)}
          </p>
          {site.pageTitle !== undefined && site.pageTitle.length > 0 && (
            <p className="truncate text-xs text-muted-foreground">Page: {site.pageTitle}</p>
          )}
        </li>
      ))}
    </ul>
  );
}
