import { nameReadings, plainName } from "@t3tools/shared/riskyNames";
import { isBrowserName } from "@t3tools/shared/waysToBlockedApps";

import type { PlannerElement, PlannerScreen } from "./ComputerPlannerActions.ts";
import {
  ACCEPTS_ELSEWHERE,
  GOES_ON_ELSEWHERE,
  JOINS_ELSEWHERE,
  SIGNS_UP_ELSEWHERE,
  SUBSCRIBES_ELSEWHERE,
  TERMS_ELSEWHERE,
} from "./ComputerPlannerCommitWords.ts";

/**
 * Which controls commit the owner: those that open an account, join, start a trial, put an address
 * on a mailing list or accept terms. The names in `riskyNames` cover what sends, pays, deletes and
 * publishes. These depend more on where they stand: "Sign Up" is a form's button or a way to one.
 * Where the screen does not settle it, the owner is asked.
 */

const WHOSE = "(?:(?:an?|my|your|our|the|new|free|this|\\d+ day) )*";
/** What may stand before it in a button: "Yes, Sign Me Up", "Agree & Join", "Log In or Sign Up". */
const LEAD =
  "^(?:(?:yes|ok|okay|please|click|tap|here|to|and|now|i|let s|(?:log|sign) ?in (?:or|and)|agree|" +
  "accept|continue|confirm|finish|save|verify|submit|quick|instant|free) )*";
/** "Don't sign me up". In "Don't have an account? Sign up" the word belongs to the question. */
const NOT_DECLINED =
  "(?<!(?:^| )(?:don t|do not|never|not|no|skip|without)(?: (?:want|wish|need|to|please|ever|let|you))* )";
const OPENERS =
  /^(?:(?:don t|do not) (?:yet )?have (?:an? )?(?:[^ ]+ )?account(?: yet)?|not (?:yet )?(?:an? )?(?:member|user|customer|subscriber|registered|signed up)(?: yet)?|no account(?: yet)?|(?:need|want) an account|new (?:here|user|customer|member|to [^ ]+)|no credit card (?:needed|required)|no thanks) /u;

/** Joining a call or a game is no membership, and joining two cells or lines is editing. */
const NOT_JOINED =
  "(?:calls?|meetings?|audio|video|voice|webinar|huddle|room|session|conference|games?|match|lobby|" +
  "(?:with|by|from|in|on|using) (?:(?:my|your|this|the|a|google|microsoft) )*(?:computer|phone|audio|video|browser|device|app|meet|teams|zoom|webex)|" +
  "computer|phone|cells|lines|tables?|paths?|shapes?|layers?|clips?|selected|selection)";
/** A plan can also be for meals or a project. */
const STARTS_A_PLAN = `(?:start|begin|activate|claim|get) ${WHOSE}(?:[^ ]+ )?plan`;
/** On a button these take the step. On a link they lead to the page where it is taken. */
const SIGN_UPS = [
  "sign ?up(?! (?:sheets?|forms?|pages?|links?|lists?|genius)(?: |$))",
  "register(?! (?:\\d+|books?|sheets?|settings|readings?|reports?)(?: |$))",
  "enrol|enroll|become an? (?:[^ ]+ )?(?:member|partner|affiliate)|rsvp",
  `(?:create|open|make|set ?up|activate) ${WHOSE}(?:[^ ]+ )?account(?! (?:settings|menu|preferences|details|options|info|page|switcher)(?: |$))`,
  `(?:start|begin|activate|claim|get) ${WHOSE}(?:[^ ]+ )?(?:trial|membership|subscription)`,
  STARTS_A_PLAN,
  "try (?:it |us |[^ ]+ )?(?:for )?free|(?:start|begin|join|get started) (?:it )?(?:for )?free|free (?:trial|sign ?up|registration|account)",
  `join(?! ${WHOSE}${NOT_JOINED}(?: |$))`,
  `(?:get|receive) ${WHOSE}(?:[^ ]+ )?newsletters?`,
  `(?:claim|reserve|save) ${WHOSE}(?:[^ ]+ )?(?:offer|spot|seat|place)`,
  `upgrade (?:now|${WHOSE}plan|to (?:pro|premium|plus))|go (?:pro|premium|plus)`,
  SIGNS_UP_ELSEWHERE,
];
const TERMS =
  "(?:terms|conditions|agreements?|licen[cs]es?|eula|polic(?:y|ies)|contract|invitations?|invites?|" +
  `offers?|membership|${TERMS_ELSEWHERE})`;
const MAILS = "(?:news|newsletters?|offers?|updates?|deals|discounts?|promotions?|tips|marketing)";
const FINISHES = `(?:complete|confirm|finish|submit) ${WHOSE}(?:registration|enroll?ment|sign ?up|membership)`;

const labelled = (source: string) => new RegExp(`${LEAD}(?:${source})(?= |$)`, "u");
const SIGNS_UP = [
  ...SIGN_UPS.map(labelled),
  /^(?:no|(?:don t|do not) have|need|want) (?:[^ ]+ )*account(?: yet)? (?:create|make|open|get) one(?= |$)/u,
];
/** These take the step wherever they stand. */
const COMMITS = [
  new RegExp(`(?:^| )${NOT_DECLINED}(?:sign|count) (?:me|us) (?:up|in)(?= |$)`, "u"),
  new RegExp(`(?:^| )${NOT_DECLINED}opt (?:me |us )?in(?= |$)`, "u"),
  new RegExp(`(?:^| )${NOT_DECLINED}(?:${SUBSCRIBES_ELSEWHERE})(?= |$)`, "u"),
  labelled(FINISHES),
  labelled(`subscribe to ${WHOSE}(?:[^ ]+ )?newsletters?`),
  labelled(`(?:e ?mail|send|text) (?:me|us) (?:[^ ]+ ){0,5}?${MAILS}`),
  labelled(
    `(?:(?:want|would like|d like|wish) to |keep )?(?:receive|get|hear about) (?:[^ ]+ ){0,5}?(?:emails?|newsletters?|offers|deals|promotions|marketing)`,
  ),
  /^(?:yes )?(?:i )?(?:have read and )?(?:agree|consent) to [^ ]/u,
  new RegExp(
    `^(?:yes )?(?:i )?(?:have read and )?accept (?:and |all )?(?:[^ ]+ ){0,4}?${TERMS}(?: |$)`,
    "u",
  ),
  /^(?:accept|agree)(?: all)? and (?:join|sign|register|create|start|subscribe)(?: |$)/u,
  new RegExp(
    `^(?=.*(?:^| )${TERMS_ELSEWHERE}(?: |$))(?=.*(?:^| )(?:${ACCEPTS_ELSEWHERE})(?: |$))`,
    "u",
  ),
];
const SIGN_UP_NOUNS =
  "(?:registration|enroll?ment)(?! (?:details|numbers?|plates?|settings|info)(?: |$))|membership application";
/** Anywhere in a heading or a title, which may only be about it: "How to cancel your registration". */
const SAYS_SIGN_UP = new RegExp(
  `(?:^| )(?:${[...SIGN_UPS, FINISHES].join("|")}|${SIGN_UP_NOUNS}|subscribe|newsletter)(?= |$)`,
  "u",
);
const STARTS_SIGN_UP = labelled(SIGN_UP_NOUNS);
/** A heading that is the step itself: "Step 2 of 3: Create Your Account". */
const TELLS_TO_SIGN_UP = [
  ...SIGN_UPS.filter((source) => source !== STARTS_A_PLAN).map(labelled),
  ...COMMITS,
  STARTS_SIGN_UP,
];
const SAYS_SIGN_IN =
  /(?:^| )(?:(?:log|sign) ?(?:in|on)|welcome back|unlock|reset (?:your |my )?password|anmelden|einloggen|inloggen|connexion|iniciar sesion|accedi|entrar)(?= |$)/u;

const COOKIE = "(?:cookies?|cerez\\p{L}*|kakor)";
const COOKIES = new RegExp(`(?:^| )${COOKIE}(?: |$)`, "u");
/** Consent to cookies is no commitment. What else the name says still counts. */
const withoutCookies = (reading: string) =>
  reading
    .replace(
      new RegExp(
        `(?:^| )${COOKIE}(?: (?:policy|policies|notice|terms|settings|preferences))?(?= |$)`,
        "gu",
      ),
      "",
    )
    .trim();

/** The parts of a name that each say something: "Not a member? Join now", "Free - Sign up". */
const clausesOf = (name: string): ReadonlyArray<string> => [
  name,
  ...name
    .split(/[^\p{L}\p{M}\p{N}\p{Cf}\s&'’_-]+|\s[-_]+\s|\n/u)
    .filter((part) => part.trim() !== ""),
];
const says = (names: ReadonlyArray<string>, rules: ReadonlyArray<RegExp>) =>
  names
    .flatMap(nameReadings)
    .map(withoutCookies)
    .flatMap((reading) => [reading, reading.replace(OPENERS, "")])
    .some((reading) => rules.some((rule) => rule.test(reading)));

/** Menus where joining and registering is about cells, print marks or a call. */
const JOINS_PARTS =
  /^(?:meetings?|calls?|edit|table|cells?|format|text|object|shapes?|paths?|layers?|arrange|clips?|lines?|layout|modify)$/u;
const SHOWS_REGISTER = /^(?:format|text|layout|view|reports?|window|print)$/u;
/**
 * Whether choosing this commits the owner. Dots at the end do not make it harmless, because many
 * apps open the sign-up itself with them. An item is read with the one under it: "Join > Cells".
 */
export const isCommittingMenu = (path: ReadonlyArray<string>): boolean =>
  path.some((item, at) => {
    const above = plainName(path[at - 1] ?? "");
    const name = plainName(item);
    const below = path[at + 1];
    if (below === undefined) {
      if (/^join(?: now)?$/u.test(name) && JOINS_PARTS.test(above)) return false;
      if (name === "register" && SHOWS_REGISTER.test(above)) return false;
    }
    return says(below === undefined ? clausesOf(item) : [`${item} ${below}`], [
      ...SIGNS_UP,
      ...COMMITS,
    ]);
  });

const FIELD = /^(?:text_field|text_area|combo_box|search_field)$/u;
const BUTTON = /button$/u;
const SEARCHES =
  /(?:^| )(?:search|filter|find(?! (?:my|your)(?: |$))|buscar|suche|suchen|rechercher|cerca|zoek|zoeken|szukaj|ara|sok|sog)(?= |$)/u;
/** Whether Enter in this field searches. "Find your email" and a search role alone do not say so. */
export const isSearchField = ({ role, name }: PlannerElement): boolean => {
  const says = plainName(name);
  return SEARCHES.test(says) || (role === "search_field" && says === "");
};
const isFormField = (element: PlannerElement) =>
  FIELD.test(element.role) && !isSearchField(element);
const isPasswordField = ({ secure, name }: PlannerElement) =>
  secure === true ||
  /(?:^| )(?:password|passcode|passwort|kennwort|contrasena|mot de passe|wachtwoord|haslo|sifre|losenord|adgangskode|senha)(?: |$)/u.test(
    plainName(name),
  );

const before = (element: PlannerElement, screen: PlannerScreen) =>
  screen.elements.slice(0, screen.elements.indexOf(element));
const isWebPage = (screen: PlannerScreen) =>
  (screen.address ?? "").trim() !== "" || isBrowserName(screen.app);

/** What ends a form with a press. "Show password", "Forgot password?" and "Apply" do not. */
const ENDS_A_FORM =
  /^(?:(?:log|sign) ?(?:in|on)|anmelden|einloggen|inloggen|search|go|submit|send|next|continue(?! with(?: |$)))(?: |$)/u;
/** Some forms draw their button as a link. No other button then ends the fields above it. */
const endsAForm = (link: PlannerElement, screen: PlannerScreen): boolean => {
  const above = before(link, screen);
  const field = above.findLastIndex(isFormField);
  return (
    field >= 0 &&
    !above
      .slice(field + 1)
      .some(({ role, name }) => BUTTON.test(role) && ENDS_A_FORM.test(plainName(name)))
  );
};

const CALLS =
  /(?:^| )(?:zoom|webex|facetime|skype|whereby|(?:microsoft|ms) teams|google meet|meetings?|video calls?)(?: |$)|^(?:teams|meet [a-z]{3} [a-z]{4} [a-z]{3})(?: |$)/u;
const CALENDARS =
  /^(?:(?:google|apple|windows|outlook|notion) )?calendar$|^(?:fantastical|busycal)$/u;
const CALL_SITES =
  /^(?:https?:\/\/)?(?:[\w-]+\.)*(?:meet\.google\.com|calendar\.google\.com|zoom\.us|webex\.com|whereby\.com|teams\.(?:microsoft|live)\.com)(?:[/:?]|$)/iu;
/** A web page chooses its own title, so only its address says that it is a call. */
const isCall = (screen: PlannerScreen) =>
  isWebPage(screen)
    ? CALL_SITES.test((screen.address ?? "").trim())
    : CALENDARS.test(plainName(screen.app)) ||
      [screen.app, screen.title].some((text) => CALLS.test(plainName(text)));
const ONLY_JOINS = new RegExp(`^(?:(?:ask to )?join(?: now)?|${JOINS_ELSEWHERE})$`, "u");

const AGREES = new RegExp(`^(?:(?:yes )?i )?(?:agree|accept|${ACCEPTS_ELSEWHERE})(?: |$)`, "u");
/** Says that the owner agrees, whatever the text beside it is. */
const ONLY_AGREES = new RegExp(
  `^(?:(?:yes )?i )?agree(?: (?:and )?(?:continue|proceed|install|close))?$|^i accept$|^accept (?:and )?(?:continue|proceed|install)$|^(?:${ACCEPTS_ELSEWHERE})(?: |$)`,
  "u",
);
/** Changes to a text or a file, and cookies. */
const ACCEPTS_AN_EDIT =
  /^accept (?:(?:all|this|the|and|move|to|incoming|current|both|selected|tracked) )*(?:changes?|suggestions?|edits?|next)(?: |$)/u;
const WRITES_TEXT = /(?:^| )(?:word|pages|writer|libreoffice|openoffice|onlyoffice)(?: |$)/u;
const GOES_ON = new RegExp(
  "^(?:ok|okay|yes|confirm|(?:continue|proceed|next)(?! (?:reading|shopping|browsing|watching|page|slide|image|photo|article|week|month|day|video)(?: |$))|" +
    `finish|done|go(?! to )|let s go|create|start|begin|activate|get started|submit|save and continue|${GOES_ON_ELSEWHERE})(?: |$)`,
  "u",
);
/** Leads into an app or a page, but after a field it hands over what was typed. */
const TAKES_DETAILS =
  /^(?:get started|get (?:early |instant )?access|request access|apply now|notify me|keep me (?:posted|updated|informed)|(?:get|send me) updates|i m in|anmelden)(?: |$)/u;

const NAMES_TERMS = new RegExp(`(?:^| )${TERMS}(?: |$)`, "u");
const PRESSING =
  "(?:continu(?:e|ing)|click(?:ing)?|tap(?:ping)?|press(?:ing)?|select(?:ing)?|proceed(?:ing)?|sign(?:ing)? up|register(?:ing)?|join(?:ing)?|creat(?:e|ing)|submit(?:ting)?)(?! to (?:use|browse|visit|read|view)(?: |$))";
/** "Clicking Continue means you accept our terms", and the same the other way round. */
const TERMS_BY_PRESSING = new RegExp(
  `(?:^| )(?:by|if you|when you|once you)? ?${PRESSING} (?:[^ ]+ ){0,25}?(?:(?:you|i|we|and|to|means|constitutes) (?:[^ ]+ ){0,3}?(?:agree|accept|consent|acknowledge)(?:ment|ance|ing)?|creates? (?:an?|your)|subscribes? you|signs? you up)(?: |$)` +
    `|(?:^| )(?:agree|accept|consent) (?:[^ ]+ ){0,25}?(?:by|when(?: you)?|if you) ${PRESSING}(?: |$)`,
  "u",
);
const COSTS = "trial|fees?|price|pay|paid|charged?|billed|purchase";
const NAMES_A_COST = new RegExp(`(?:^| )(?:${COSTS})(?= |$)`, "u");
const NAMES_A_NEWSLETTER = /(?:^| )newsletters?(?= |$)/u;
const isPriced = (text: string) => /[$€£]/u.test(text) || NAMES_A_COST.test(plainName(text));
/** What a cookie notice does not talk about. */
const MORE_THAN_COOKIES = new RegExp(
  `(?:^| )(?:terms|conditions|agreements?|licen[cs]es?|eula|contract|offers?|membership|subscriptions?|newsletters?|accounts?|${COSTS}|${TERMS_ELSEWHERE})(?= |$)`,
  "u",
);
const PRIVACY = /(?:^| )privacy (?:policy|notice|statement)(?: |$)/u;
const isMore = (text: string) =>
  isPriced(text) || MORE_THAN_COOKIES.test(withoutCookies(plainName(text)));
const isOnlyCookies = (text: string) => COOKIES.test(plainName(text)) && !isMore(text);
/** One sentence for both, so that the yes to cookies is also one to a newsletter or a price. */
const isCookiesAndMore = (text: string) =>
  COOKIES.test(plainName(text)) && (isPriced(text) || NAMES_A_NEWSLETTER.test(plainName(text)));
const isOnlyPrivacy = (text: string) => PRIVACY.test(plainName(text)) && !isMore(text);

/** What can be pressed is not read as text. A link is, because terms are often one. */
const NOT_TEXT = /^(?:(?:\w+_)?button|menu|menu_item|tab|checkbox|radio|switch)$/u;
const textOf = (element: PlannerElement): ReadonlyArray<string> =>
  NOT_TEXT.test(element.role) ? [] : [element.name].filter((name) => name.trim() !== "");
/** The text in the smallest part of the screen around this that has any. */
const closestText = (element: PlannerElement, screen: PlannerScreen): ReadonlyArray<string> => {
  const byRef = new Map(screen.elements.map((entry) => [entry.ref, entry]));
  const isInside = (entry: PlannerElement, holder: string | undefined) => {
    const seen = new Set<string>();
    let at = entry.parent;
    while (at !== undefined && at !== holder && !seen.has(at)) {
      seen.add(at);
      at = byRef.get(at)?.parent;
    }
    return at === holder;
  };
  const tried = new Set<string>();
  let holder = element.parent;
  while (holder !== undefined && !tried.has(holder)) {
    tried.add(holder);
    const part = holder;
    const texts = screen.elements.flatMap((entry) =>
      entry.ref !== element.ref && isInside(entry, part) ? textOf(entry) : [],
    );
    if (texts.length > 0) return texts;
    holder = byRef.get(holder)?.parent;
  }
  return screen.elements.flatMap((entry) => (entry.ref === element.ref ? [] : textOf(entry)));
};
/** On a long page the terms can stand in the part just above the one with the button. */
const NEARBY = 12;

/** "Accept" alone. The text beside it says what is accepted. */
const acceptsTerms = (
  name: string,
  element: PlannerElement,
  screen: PlannerScreen,
  around: ReadonlyArray<string>,
): boolean => {
  if (ACCEPTS_AN_EDIT.test(name)) return false;
  const closest = closestText(element, screen);
  if (closest.some(isCookiesAndMore)) return true;
  if (COOKIES.test(name)) return false;
  const isNotice =
    closest.some(isOnlyCookies) &&
    closest.every((text) => isOnlyCookies(text) || isOnlyPrivacy(text));
  if (isNotice) return false;
  if (ONLY_AGREES.test(name)) return true;
  // The text is the owner's own, whatever it is about, and each change in it is accepted or not.
  const reviewsEdits =
    !isWebPage(screen) &&
    WRITES_TEXT.test(plainName(screen.app)) &&
    screen.elements.some((entry) => BUTTON.test(entry.role) && /^reject/iu.test(entry.name));
  if (reviewsEdits) return false;
  const nearby = before(element, screen)
    .slice(-NEARBY)
    .filter(({ role }) => role !== "link")
    .flatMap(textOf);
  return [...closest, ...around, ...nearby].some(
    (text) => !isOnlyCookies(text) && NAMES_TERMS.test(plainName(text)),
  );
};

const SIGN_UP_ADDRESS =
  /^(?:https?:\/\/)?[^/?#]+\/(?:[^?#]*[/_-])?(?:sign[-_]?up|register|registration|join|enroll?|create[-_]?account)(?:[/?#._-]|$)/iu;
const SIGN_IN_ADDRESS =
  /^(?:https?:\/\/)?[^/?#]+\/(?:[^?#]*[/_-])?(?:log[-_]?in|sign[-_]?in)(?:[/?#._-]|$)/iu;
const saySignUp = (texts: ReadonlyArray<string>) =>
  texts.some((text) => nameReadings(text).some((reading) => SAYS_SIGN_UP.test(reading)));
/**
 * Whether a heading here is the sign-up itself. One that only mentions it counts with a field,
 * terms or a price below it.
 */
const isHeadedSignUp = (above: ReadonlyArray<PlannerElement>, screen: PlannerScreen): boolean =>
  // The title of a window is often a file's name, so there the words have to come first.
  (!isWebPage(screen) &&
    says(clausesOf(screen.title), [...SIGNS_UP, ...COMMITS, STARTS_SIGN_UP])) ||
  above.some(
    ({ role, name }, at) =>
      role === "heading" &&
      saySignUp([name]) &&
      (says(clausesOf(name), TELLS_TO_SIGN_UP) ||
        above
          .slice(at + 1)
          .some(
            (entry) =>
              isFormField(entry) ||
              textOf(entry).some((text) => isPriced(text) || NAMES_TERMS.test(plainName(text))),
          )),
  );
/** What the title and the address say a form is for, when no heading is a sign-up. */
const formIsFor = (
  above: ReadonlyArray<PlannerElement>,
  screen: PlannerScreen,
): "sign-in" | "sign-up" | null => {
  const headings = above.filter(({ role }) => role === "heading").map(({ name }) => name);
  if ([...headings, screen.title].some((text) => SAYS_SIGN_IN.test(plainName(text)))) {
    return "sign-in";
  }
  if (!isWebPage(screen)) return null;
  const address = (screen.address ?? "").trim();
  if (saySignUp([screen.title]) || SIGN_UP_ADDRESS.test(address)) return "sign-up";
  return SIGN_IN_ADDRESS.test(address) ? "sign-in" : null;
};
/**
 * Whether what stands above this button is a sign-up: a heading says so, or there are fields and
 * the title or the address says so, or a password is asked for and nothing says it is a sign-in.
 */
const isOnASignUp = (element: PlannerElement, screen: PlannerScreen): boolean => {
  const above = before(element, screen);
  if (isHeadedSignUp(above, screen)) return true;
  const fields = above.filter(isFormField);
  if (fields.length === 0) return false;
  const purpose = formIsFor(above, screen);
  if (purpose !== null) return purpose === "sign-up";
  return fields.some(isPasswordField) && fields.some((field) => !isPasswordField(field));
};

const SIGNS_IN = /^(?:(?:log|sign) ?(?:in|on)|anmelden|einloggen|inloggen)$/u;
/**
 * Whether Enter in this field signs in, whatever else the page offers: the sign-in's button comes
 * right after it, with no other button, field or way to sign up in between.
 */
export const isSignInField = (field: PlannerElement, screen: PlannerScreen): boolean => {
  const above = before(field, screen);
  const next = screen.elements
    .slice(above.length + 1)
    .find(
      (entry) =>
        FIELD.test(entry.role) || BUTTON.test(entry.role) || isCommitment(entry, screen, () => []),
    );
  return (
    next !== undefined &&
    BUTTON.test(next.role) &&
    SIGNS_IN.test(plainName(next.name)) &&
    !isHeadedSignUp(above, screen) &&
    formIsFor(above, screen) !== "sign-up"
  );
};

/** "Accept" and "Continue" say nothing alone. The text and the headings above say what they answer. */
const answersACommitment = (
  element: PlannerElement,
  screen: PlannerScreen,
  around: () => ReadonlyArray<string>,
): boolean => {
  const name = plainName(element.name);
  if (AGREES.test(name) && acceptsTerms(name, element, screen, around())) return true;
  if (TAKES_DETAILS.test(name) && before(element, screen).some(isFormField)) {
    // In German this is a sign-in when a password is asked for.
    if (!name.startsWith("anmelden") || !before(element, screen).some(isPasswordField)) return true;
  }
  if (!GOES_ON.test(name)) return false;
  // Such a sentence is about a button like this one, however far from it on the page it stands.
  const isByPressing = screen.elements
    .flatMap(textOf)
    .some((text) => !isOnlyCookies(text) && TERMS_BY_PRESSING.test(plainName(text)));
  return isByPressing || isOnASignUp(element, screen);
};

/** Only a place to type, or a part of the screen that holds others. */
const NEVER_PRESSES = /^(?:window|text_field|text_area|search_field|web_area)$/u;
/** Names what is in a list: a message about joining, a file. A short one can be the step itself. */
const LISTED = /^(?:row|cell|list_item)$/u;
const LISTED_MAX_WORDS = 6;
const NAMES_A_FILE = /\.[a-z0-9]{2,5}$/iu;
const TICKED = /^(?:checkbox|radio|switch|menu_item)$/u;

/**
 * Whether pressing this commits the owner. `around` is the text near it, which only a button that
 * says nothing by itself is judged by.
 */
export const isCommitment = (
  element: PlannerElement,
  screen: PlannerScreen,
  around: () => ReadonlyArray<string>,
): boolean => {
  const { role, name } = element;
  // Taking a tick away takes the step back.
  if (NEVER_PRESSES.test(role) || (element.checked === true && TICKED.test(role))) return false;
  // One of several tabs shows its form. A tab alone is a button drawn as one.
  const isView =
    role === "tab" &&
    screen.elements.some(
      (entry) =>
        entry.role === "tab" && entry.ref !== element.ref && entry.parent === element.parent,
    );
  if (isView) return false;
  const isListed = LISTED.test(role);
  if (isListed) {
    const isLong = plainName(name).split(" ").length > LISTED_MAX_WORDS;
    if (isLong || NAMES_A_FILE.test(name.trim())) return false;
  }
  const names = isListed ? [name] : clausesOf(name);
  // Its words and picture are read as parts of their own.
  const holder = screen.elements.find(({ ref }) => ref === element.parent);
  const link = [element, holder].find((entry) => entry?.role === "link");
  if (says(names, COMMITS)) return true;
  if (says(names, SIGNS_UP)) {
    if (ONLY_JOINS.test(plainName(name)) && isCall(screen)) return false;
    return link === undefined || endsAForm(link, screen);
  }
  const isButton =
    BUTTON.test(role) ||
    (holder !== undefined && BUTTON.test(holder.role)) ||
    (link !== undefined && endsAForm(link, screen));
  return isButton && answersACommitment(element, screen, around);
};
