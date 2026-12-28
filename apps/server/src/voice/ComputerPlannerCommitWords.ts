/**
 * The words of `ComputerPlannerCommits` in other languages, as `plainName` gives them: in lower
 * case and without accents. German, Spanish, French, Italian, Portuguese, Dutch, Polish, Turkish,
 * Swedish, Danish and Norwegian.
 */

const anyOf = (...sources: ReadonlyArray<string>) => sources.join("|");

/** "Anmelden" is not here: on most German screens it is the sign-in. */
export const SIGNS_UP_ELSEWHERE = anyOf(
  "(?:jetzt |kostenlos |gratis )*(?:registrieren|(?:ein |mein |neues )*konto (?:erstellen|eroffnen|anlegen)|beitreten|mitglied werden|testen|probetraining|newsletter (?:abonnieren|bestellen|anmelden))",
  "zum newsletter anmelden|registrierung",
  "(?:crear|abrir) (?:una |mi |tu )?cuenta|registrar(?:se|me)|registrate|unirse|unirme|unete|inscribir(?:se|me)|inscribete|inscripcion|hazte (?:socio|miembro)|(?:prueba|probar) gratis",
  "s inscrire|je m inscris|inscrivez vous|inscription|creer (?:un |mon |votre )?compte|rejoindre|rejoignez(?: nous)?|devenir membre|adherer|(?:essai|essayer) gratuit(?:ement)?",
  "iscriviti|iscriversi|iscrizione|registrati|crea (?:un |il mio |il tuo )?account|unisciti|diventa (?:membro|socio)|prova grat(?:is|uita)",
  "(?:criar|abrir) (?:uma |minha |sua )?conta|cadastr(?:e|ar) se|cadastrar|inscrev(?:a|er) se|regist(?:e|re|ar|rar) se|junte se|torne se (?:membro|socio)|(?:teste|experimente) gratis",
  "aanmelden|meld (?:je|u) aan|registreren|registreer|(?:een )?(?:account|profiel) (?:aanmaken|maken)|maak (?:een )?account(?: aan)?|inschrijven|schrijf (?:je|u|me) in|lid worden|word lid|deelnemen|gratis proberen|probeer gratis",
  "zarejestruj(?: sie)?|rejestracja|(?:zaloz|utworz|stworz) (?:nowe )?konto|dolacz|zapisz sie|wyprobuj za darmo",
  "(?:hemen |ucretsiz )*(?:kayit ol|uye ol|kaydol|hesap (?:olustur|ac)|katil|dene)|abone ol",
  "(?:skapa|oppna) (?:ett )?konto|registrera(?: dig)?|bli medlem|ga med|anmal (?:dig|mig)|prova gratis|starta gratis",
  "(?:opret|opprett) (?:en )?(?:konto|profil|bruger|bruker)|registrer(?: dig| deg)?|bliv medlem|tilmeld(?: dig| mig)?|meld (?:dig|deg) (?:ind|inn|til|pa)|prov gratis",
);

/** "Subscribe" on its own. The English one is in `riskyNames`. */
export const SUBSCRIBES_ELSEWHERE = "suscribirse|suscribete|s abonner|abonnieren|abbonati|assinar";

/** Only "join", which on a call is no membership. */
export const JOINS_ELSEWHERE = anyOf(
  "(?:jetzt )?beitreten|unirse|unirme|unete|rejoindre|unisciti|deelnemen|dolacz|katil|ga med",
);

/**
 * Accepts on its own. The text beside it may be in a language nobody here reads, so these ask where
 * an English "Accept" looks for terms first. "Aceptar" is not here: it is the OK of every dialog.
 */
export const ACCEPTS_ELSEWHERE = anyOf(
  "(?:ich )?(?:stimme zu|akzeptiere)|(?:alle )?(?:akzeptieren|zustimmen)|einverstanden",
  "j accepte|accepter|acepto|estoy de acuerdo|accetto|accetta|aceito|concordo",
  "akkoord|(?:ik )?ga akkoord|accepteren|ik accepteer",
  "akceptuje|akceptuj|zgadzam sie|wyrazam zgode",
  "kabul et|kabul ediyorum|onayliyorum",
  "(?:jag )?(?:godkanner|accepterar)|godkann|acceptera|(?:jeg )?(?:accepterer|godkender|godtar)|godkend|godta",
);

export const TERMS_ELSEWHERE = anyOf(
  "agb|agbs|nutzungsbedingungen|geschaftsbedingungen|bedingungen|vertrag",
  "terminos|condiciones|contrato|cgu|cgv|termini|condizioni|contratto|termos|condicoes",
  "voorwaarden|regulamin|warunki|kosullar\\p{L}*|sartlar\\p{L}*|sozlesme\\p{L}*",
  "villkor|villkoren|vilkar|vilkarene|betingelser|betingelserne",
);

export const GOES_ON_ELSEWHERE = anyOf(
  "weiter|fortfahren|los geht s|continuar|siguiente|aceptar|aceitar|continuer|suivant|valider|continua|avanti",
  "seguinte|doorgaan|volgende|dalej|kontynuuj|devam|ileri|fortsatt|nasta|fortsæt|næste|neste",
);
