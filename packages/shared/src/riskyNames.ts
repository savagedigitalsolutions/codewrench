/**
 * Which names say that a control sends, pays, deletes or publishes. The desktop asks the owner before
 * it presses such a one, and the planner on the server holds it back, by these same rules. Pure text
 * matching. What each side makes of a name by where it stands is its own.
 */

/** `unclear` is a control whose name does not say what it does. It waits like the rest. */
export type ConfirmKind = "send" | "pay" | "delete" | "publish" | "unclear";

const phrase = (source: string) => new RegExp(`(?:^| )(?:${source})(?= |$)`, "u");
const whole = (source: string) => new RegExp(`^(?:${source})$`, "u");

/** Everyday commands that only share a word with a risky one. Taken out before looking. */
const HARMLESS = new RegExp(
  "(?:^| )(?:send (?:to back|backwards?|behind)|submit search|post (?:production|office|it note)|" +
    "remove (?:backgrounds?|filters?|formatting|highlights?|effects?)|erase tool|" +
    "pay (?:stubs?|periods?|rates?|history)|transfer (?:mode|speed)|charge battery|" +
    "subscribe to (?:our |the )?newsletter|reset (?:filters?|zoom|view|layout|search)|" +
    "merge (?:cells|across|and center|center|layers|down|visible)|wire (?:frames?|mesh))(?= |$)",
  "gu",
);
/** A link that explains something does not do it. A button with such a name still might. */
export const EXPLAINS =
  /^(?:how (?:to|do|does)|why|what (?:is|are)|learn (?:more|how|about)|about) /u;
const OBJECT =
  "(?:a |an |the |your |this |all )?(?:payments?|purchase|orders?|booking|reservation|bid)";
const WRITTEN = "(?:invoices?|clients?|customers?|leads?|estimates?|quotes?|proposals?|contracts?)";
/** What follows "Post" where the two name a thing, such as "Post Settings". */
const POST_THINGS = "settings|options|preferences|processing|production|details|office";
/** The same, but only as the whole name: "Post Title and Publish" sends it. */
const POST_PARTS =
  "insights|analytics|history|preview|title|type|format|date|tags|categories|editor|templates|mortem";
/** What is planned after an event: "Post-Wedding Timeline" names it, "Post Wedding Photos" sends. */
const POST_EVENT =
  "(?:wedding|event|shoot|session) " +
  "(?:timeline|checklist|survey|notes|details|questionnaire|follow up|processing)";
const BINNED =
  "(?:items?|files?|folders?|conversations?|messages?|emails?|threads?|chats?|notes?|photos?|" +
  "pictures?|images?|videos?|documents?|posts?|comments?|drafts?)";

/** On names in lower case without accents or punctuation. */
const CONFIRM_RULES: ReadonlyArray<readonly [ConfirmKind, ReadonlyArray<RegExp>]> = [
  [
    "send",
    [
      phrase("sends?|resend|submits?|enviar|envoyer|senden|absenden|invia|inviare"),
      /^(?:reply|invite)(?: |$)/u,
      phrase(`(?:email|text|message|notify|forward) (?:to|now|all|everyone|them|${WRITTEN})`),
      phrase(
        "deliver (?:(?:the|this|your|all) )?(?:final )?(?:galler(?:y|ies)|photos?|videos?|files?|albums?|now)|deliver to (?:(?:the|this|your) )?clients?",
      ),
      whole("deliver"),
      phrase("forward (?:message|email)|schedule (?:send|message|email|post)"),
      whole("schedule"),
      // The "&" of "Sign & Accept" is gone by now.
      phrase("sign and"),
      /^sign (?:accept|agree|approve|complete|continue|finish|return|confirm|close)(?: |$)/u,
    ],
  ],
  [
    "pay",
    [
      phrase("pays?|buys?|purchase|checkout|subscribe|donate|transfer|refund|charge|withdraw|wire"),
      phrase("pagar|comprar|kaufen|bezahlen|acheter|payer|paga|compra"),
      phrase(`(?:confirm|make|complete|authorize|process|finish|place|submit) ${OBJECT}`),
      phrase("(?:order|book|reserve|rent|upgrade|check out) now|check out (?:with|as)|add funds"),
      phrase(
        "(?:request|record|collect) (?:(?:a|the|your) )?(?:payments?|deposit)|mark (?:[^ ]+ ){0,6}(?:un)?paid",
      ),
      whole("check out|payment|order|upgrade"),
    ],
  ],
  [
    "delete",
    [
      phrase(
        "deletes?|removes?|erases?|discard|uninstall|trash|overwrite|revert|void|deactivate|wipe|revoke|" +
          "reset|destroy|terminate|purge|unsubscribe",
      ),
      phrase("eliminar|borrar|supprimer|loschen|elimina|eliminare|excluir"),
      phrase("don t save|empty (?:the )?(?:recycle )?bin|to (?:the )?recycle bin"),
      // Video editors call their folders bins: "Add to Bin", "Go to Bin".
      phrase(
        "move (?:[^ ]+ )*to (?:the )?bin|(?:put|throw|drop) (?:[^ ]+ )*in(?:to)? (?:the )?(?:recycle )?bin",
      ),
      // "Bin 3" and "Bin Settings" name one.
      /^bin (?:it|this|that|these|those|them|all|selected|selection|forever|permanently|now)(?: |$)/u,
      new RegExp(`^bin (?:(?:the|your|my|\\d+) )*${BINNED}(?: |$)`, "u"),
      phrase("clear (?:all|everything|history|data|list)|close account"),
      phrase("cancel (?:the |my |your )?(?:subscription|order|booking|membership|plan|account)"),
      phrase("replace (?:the )?(?:existing |original )?(?:files?|items?)"),
      whole("empty|replace"),
    ],
  ],
  [
    "publish",
    [
      phrase(
        "publish|publishes|unpublish|merge|go live|tweet|repost|deploy|make public|publicar|publier|veroffentlichen",
      ),
      // "Post" sends one, whatever it is; "Blog post" and "Read post" only name one.
      new RegExp(
        `^post(?! (?:(?:${POST_THINGS}|${POST_EVENT})(?: |$)|(?:${POST_PARTS})$))(?: |$)`,
        "u",
      ),
      /^share(?:$| (?:now|publicly|post|with|to)(?: |$))/u,
      phrase("(?:launch|start|activate) campaign"),
      phrase("(?:add|post) comment|update (?:page|post|site|now)"),
      whole("comment|update|release"),
    ],
  ],
];
const WARNS = phrase(
  "deleted|erased|permanently|(?:cannot|can t|can not) be undone|overwritten|lose your changes",
);
const CHARGES = phrase("charged|billed");
const DELIVERS = phrase("(?:will|to) be (?:sent|emailed|texted|notified)");

/** Says nothing by itself: what it does is written beside it. A control with no name is not here. */
export const NEUTRAL =
  /^(?:ok|okay|yes|sure|allow|save|confirm|continue|proceed|done|next|apply|accept|agree|approve|finish|got it|i agree|i understand|go ahead)(?: |$)/u;
/** Those that answer a question, so one whose question is out of view is not pressed unasked. */
export const ANSWERS = /^(?:ok|okay|yes|sure|confirm|proceed|go ahead)(?: |$)/u;

/** Letters drawn like a Latin one, and that one. */
const LOOK_ALIKES = new Map(
  (
    "\u0410a \u0430a \u0412b \u0415e \u0435e \u041ak \u043ak \u041cm \u043cm \u041dh " +
    "\u041eo \u043eo \u0420p \u0440p \u0421c \u0441c \u0422t \u0442t \u0423y \u0443y " +
    "\u0425x \u0445x \u0405s \u0455s \u0406i \u0456i \u0408j \u0458j \u0501d \u04bbh " +
    "\u04c0l \u04cfl \u051bq \u051dw \u0391a \u03b1a \u0392b \u0395e \u03b5e \u0396z " +
    "\u0397h \u0399i \u03b9i \u039ak \u03bak \u039cm \u039dn \u03bdv \u039fo \u03bfo " +
    "\u03a1p \u03c1p \u03a4t \u03a5y \u03a7x \u0131i \u0142l \u0141l \u00f8o \u00d8o " +
    "\u0251a \u0261g \u026ai \u0274n \u0280r \u0299b \u029ch \u029fl \u028fy \u1d00a " +
    "\u1d04c \u1d05d \u1d07e \u1d0aj \u1d0bk \u1d0dm \u1d0fo \u1d18p \u1d1bt \u1d1cu " +
    "\u1d20v \u1d21w \u1d22z \ua731s \ua730f \u0262g " +
    "\u0432b \u043dh \u03b2b \u03b6z \u03b7h \u03bcm \u03c4t \u03c5y \u03c7x"
  )
    .split(" ")
    .map((pair) => [pair[0]!, pair[1]!]),
);

const inLatin = (text: string) =>
  text.replace(/[^\p{ASCII}]/gu, (letter) => LOOK_ALIKES.get(letter) ?? letter);

/** A name in lower case, with single spaces for all that is no letter or number. */
export const plainName = (text: string): string =>
  // Before and after, because some letters look Latin in only one of the two cases.
  inLatin(
    inLatin(text.normalize("NFKD"))
      .replace(/[\p{Cf}\p{M}]/gu, "")
      .toLowerCase(),
  )
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ")
    // "S e n d" reads as Send to a person.
    .replace(/(?<=^| )\p{L}(?: \p{L}){2,}(?= |$)/gu, (letters) => letters.replaceAll(" ", ""));

/** What a name may say. Windows marks a shortcut letter with "&", even inside a word: "Se&nd". */
export const nameReadings = (name: string): ReadonlyArray<string> => [
  ...new Set([plainName(name.replaceAll("&", "")), plainName(name)]),
];

/** Whether a name is in another alphabet, where the rules cannot say that it is harmless. */
export const isUnreadableName = (name: string): boolean =>
  /[^\P{L}\p{Script=Latin}]/u.test(name.normalize("NFKC"));

/** Whether this is the "Send To" of a menu, which only shows the places something can be sent to. */
export const isSendToMenu = ({ role, name }: { readonly role: string; readonly name: string }) =>
  /^menu(?:_item)?$/u.test(role) && nameReadings(name).includes("send to");

/** What one reading of a name says it does, or null. */
export function riskOfReading(reading: string): ConfirmKind | null {
  const text = reading.replace(HARMLESS, " ").trim();
  return CONFIRM_RULES.find(([, rules]) => rules.some((rule) => rule.test(text)))?.[0] ?? null;
}

/** What a dialog says about its OK button without naming the act, or null. */
export function riskOfWarning(says: string): ConfirmKind | null {
  const text = plainName(says);
  if (WARNS.test(text)) return "delete";
  if (CHARGES.test(text)) return "pay";
  return DELIVERS.test(text) ? "send" : null;
}
