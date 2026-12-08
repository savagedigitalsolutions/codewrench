/**
 * Whether a page in an agent's or the shared browser is asking someone to sign in: by what the
 * page shows (a password or one-time-code field) and by its address.
 *
 * @module signInPage
 */

/**
 * What a page says about itself. A one-time-code field counts as sign-in too: a card must not
 * close while the owner is between the password and the two-step code.
 */
export const PAGE_STATE =
  "({ ready: document.readyState, visible: document.visibilityState === 'visible', password: document.querySelector('input[type=password]') !== null, code: document.querySelector('input[autocomplete=one-time-code]') !== null })";

export interface PageState {
  readonly ready?: string;
  readonly visible?: boolean;
  readonly password?: boolean;
  readonly code?: boolean;
}

/**
 * Sign-in pages by address: OpenID Connect (Keycloak and others, including its later steps such
 * as the two-step code), OAuth consent, Google, and the usual paths.
 */
const SIGN_IN_URL =
  /\/protocol\/openid-connect\/auth\b|\/login-actions\/|\/oauth2?\/authorize\b|^https:\/\/accounts\.google\.com\/|\/(?:log-?in|sign-?in|auth\/login|mfa|2fa|two-factor)(?:[/?#]|$)/iu;

const isSignInUrl = (url: string): boolean => SIGN_IN_URL.test(url);

export const isSignInPage = (state: PageState | undefined, url: string): boolean =>
  state?.password === true || state?.code === true || isSignInUrl(url);
