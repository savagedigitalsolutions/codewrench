import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  accountEndpoints,
  buildAccountAuthorizeUrl,
  readAccountCallback,
  type AccountAuthConfig,
  type AccountIdentity,
  type AccountTokens,
} from "@t3tools/shared/accountAuth";
import * as Linking from "expo-linking";
import { AppState } from "react-native";
import {
  deleteChunkedSecureItem,
  getChunkedSecureItem,
  setChunkedSecureItem,
} from "../../persistence/chunked-secure-store";
import * as WebBrowser from "expo-web-browser";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { createAccountAuthRequest } from "./accountPkce";
import {
  AccountSignInError,
  createAccountSessionController,
  type AccountTokenOptions,
  type AccountTokenStorage,
} from "./accountSessionController";
import { leaveCloudRings } from "./cloud-drafts";

const ACCOUNT_TOKENS_KEY = "t3code.cloud.account-tokens";
const ACCOUNT_CALLBACK_PATH = "account-callback";

export type AccountSignInResult =
  | { readonly status: "signed_in" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly message: string };

export interface AccountSession {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly identity: AccountIdentity | null;
  /** The Keycloak access token the relay accepts, refreshed when needed. Null when signed out. */
  readonly getToken: (options?: AccountTokenOptions) => Promise<string | null>;
  /** Opens the hosted sign-in form. */
  readonly signIn: () => Promise<AccountSignInResult>;
  /** Opens the hosted registration form. */
  readonly signUp: () => Promise<AccountSignInResult>;
  readonly signOut: () => Promise<void>;
  /** Opens the account page (profile, password, sessions) in the browser. */
  readonly openAccount: () => Promise<void>;
}

// Used when cloud sign-in is not configured: nothing is signed in and nothing can sign in.
const UNCONFIGURED_SESSION: AccountSession = {
  isLoaded: true,
  isSignedIn: false,
  identity: null,
  getToken: async () => null,
  signIn: async () => ({ status: "failed", message: "Sign in is not configured." }),
  signUp: async () => ({ status: "failed", message: "Sign in is not configured." }),
  signOut: async () => {},
  openAccount: async () => {},
};

const AccountSessionContext = createContext<AccountSession>(UNCONFIGURED_SESSION);

export function useAccountSession(): AccountSession {
  return useContext(AccountSessionContext);
}

const secureStorage: AccountTokenStorage = {
  read: async () => {
    const raw = await getChunkedSecureItem(ACCOUNT_TOKENS_KEY);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Partial<AccountTokens>;
      return typeof value.accessToken === "string" && typeof value.expiresAtEpochMs === "number"
        ? {
            accessToken: value.accessToken,
            refreshToken: value.refreshToken ?? null,
            idToken: value.idToken ?? null,
            expiresAtEpochMs: value.expiresAtEpochMs,
          }
        : null;
    } catch {
      return null;
    }
  },
  write: (tokens) => setChunkedSecureItem(ACCOUNT_TOKENS_KEY, JSON.stringify(tokens)),
  clear: () => deleteChunkedSecureItem(ACCOUNT_TOKENS_KEY),
};

export function AccountSessionProvider(props: {
  readonly config: AccountAuthConfig;
  readonly children: ReactNode;
}) {
  const { issuer, clientId } = props.config;
  const [controller] = useState(() =>
    createAccountSessionController({
      config: { issuer, clientId },
      storage: secureStorage,
      fetch: (input, init) => fetch(input, init),
    }),
  );
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // If the app launched before first unlock and the initial keychain read failed,
  // re-read stored tokens once the app becomes active instead of leaving the user logged out.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void controller.retryLoadIfNeeded();
      }
    });
    return () => subscription.remove();
  }, [controller]);

  const session = useMemo<AccountSession>(() => {
    const authenticate = async (mode: "sign_in" | "sign_up"): Promise<AccountSignInResult> => {
      try {
        const request = await createAccountAuthRequest();
        const redirectUri = Linking.createURL(ACCOUNT_CALLBACK_PATH);
        const result = await WebBrowser.openAuthSessionAsync(
          buildAccountAuthorizeUrl({
            config: { issuer, clientId },
            mode,
            redirectUri,
            challenge: request.challenge,
            state: request.state,
          }),
          redirectUri,
        );
        if (result.type !== "success") return { status: "cancelled" };
        const callback = readAccountCallback(result.url, request.state);
        if (!callback.ok) {
          return callback.reason === "denied"
            ? { status: "cancelled" }
            : { status: "failed", message: "Sign in could not be verified. Try again." };
        }
        await controller.completeSignIn({
          code: callback.code,
          verifier: request.verifier,
          redirectUri,
        });
        return { status: "signed_in" };
      } catch (error) {
        return {
          status: "failed",
          message:
            error instanceof AccountSignInError
              ? error.message
              : "Could not open the sign-in page.",
        };
      }
    };
    return {
      isLoaded: snapshot.isLoaded,
      isSignedIn: snapshot.tokens !== null,
      identity: snapshot.identity,
      getToken: controller.getToken,
      signIn: () => authenticate("sign_in"),
      signUp: () => authenticate("sign_up"),
      signOut: async () => {
        // Signed out, the account's servers refuse this phone, and could go on ringing it.
        const left = await runAtomCommand(appAtomRegistry, leaveCloudRings, undefined, {
          reportFailure: false,
          reportDefect: false,
        });
        try {
          await controller.signOut();
        } finally {
          if (left._tag === "Success") left.value();
        }
      },
      openAccount: async () => {
        await WebBrowser.openBrowserAsync(accountEndpoints(issuer).account);
      },
    };
  }, [clientId, controller, issuer, snapshot]);

  return (
    <AccountSessionContext.Provider value={session}>
      {props.children}
    </AccountSessionContext.Provider>
  );
}
