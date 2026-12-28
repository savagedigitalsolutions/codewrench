import { describe, expect, it } from "@effect/vitest";

import {
  checkPlannerAction,
  parsePlannerAction,
  type PlannerElement,
  type PlannerRefusal,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";
import { isRiskyKeys } from "./ComputerPlannerRisk.ts";

const element = (
  ref: string,
  role: string,
  name: string,
  rest: Partial<PlannerElement> = {},
): PlannerElement => ({
  ref,
  role,
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: role === "text_field" ? ["focus", "set_text"] : ["press"],
  parent: "page",
  ...rest,
});
const page = (
  elements: ReadonlyArray<PlannerElement>,
  rest: Partial<PlannerScreen> = {},
): PlannerScreen => ({
  os: "macos",
  app: "Google Chrome",
  title: "Harbor Rowing Club",
  // Only a page in the browser has one.
  ...(rest.app === undefined ? { address: "https://rowing.example/start" } : {}),
  truncated: false,
  windows: [],
  elements,
  ...rest,
});
const check = (action: object, on: PlannerScreen): PlannerRefusal | null => {
  const shown = on.elements.map(({ ref }) => ref);
  const checked = checkPlannerAction(JSON.stringify(action), on, { shown });
  return checked.ok ? null : checked.refusal;
};
const press = (on: PlannerScreen, ref = "e1") => check({ action: "press_element", ref }, on);
const keys = (on: PlannerScreen, pressed: string) =>
  check({ action: "press_keys", keys: pressed }, on);
const pressed = (role: string, name: string) => press(page([element("e1", role, name)]));

describe("a button that commits the owner", () => {
  it.each([
    "Sign Up Free",
    "Yes, Sign Me Up!",
    "Sign up without a credit card",
    "Register",
    "Register Now",
    "Create Account",
    "Create my free account",
    "Create your Google Account",
    "Open an account",
    "Enroll Today",
    "Become a Member",
    "Join",
    "Join the Waitlist",
    "Agree & Join",
    "Start My 14-Day Free Trial",
    "Start Membership",
    "Subscribe to our newsletter",
    "Get the weekly newsletter",
    "Opt In",
    "RSVP",
    "Count Me In",
    "Complete Registration",
    "I Agree",
    "I agree to the Terms of Service",
    "Accept Terms & Conditions",
    "Agree to terms and cookies",
    "Accept Invitation",
    "Konto erstellen",
    "Crear una cuenta",
    "S'inscrire",
    "Iscriviti",
    // The decline, or the question, is about something else than the step.
    "Don't have an account? Sign up",
    "Not a member? Join now",
    "No credit card needed - Start free trial",
    "No thanks, sign me up anyway",
    "New here? Create an account",
    "Free: create account",
    "No account? Create one",
    "Try it free",
    "Start for free",
    "Make an account",
    "Set up my account",
    "Activate account",
    "Accept & Continue",
    "Únete",
    "Inscribirse",
    "Inscription",
    "J'accepte",
    "Mitglied werden",
    "Zustimmen",
    "Akzeptieren",
    "AGB akzeptieren",
    "Accetto",
    "Aanmelden",
    "Account aanmaken",
    "Akkoord",
    "Zarejestruj się",
    "Załóż konto",
    "Akceptuję",
    "Kayıt ol",
    "Üye ol",
    "Kabul ediyorum",
    "Skapa konto",
    "Bli medlem",
    "Godkänn",
    "Opret konto",
    "Tilmeld",
    "Godkend",
  ])("waits for a yes: %s", (name) => {
    expect(pressed("button", name)).toBe("needs_confirmation");
  });

  it.each([
    "Sign In",
    "Log In",
    "Continue with Email",
    "Sign-Up Sheet",
    "Register 2",
    "Registration Details",
    "Open Account Settings",
    "Join a call",
    "Join Table",
    "Join with Computer Audio",
    "Accept All Cookies",
    "Accept cookie policy",
    "Don't Sign Me Up",
    "No, don't join",
    "Don't have an account",
    "Not now, don't create an account",
    "Join Voice",
    "Join Game",
    "Anmelden",
    "Accept",
    "Continue",
    "Terms of Service",
  ])("is not this one: %s", (name) => {
    expect(pressed("button", name)).toBeNull();
  });

  it("goes ahead once the owner approved that button", () => {
    const on = page([element("e1", "button", "Create Account")], { snapshot: "s1" });
    const approval = { ref: "e1", snapshot: "s1" };
    const action = { action: "press_element", ref: "e1" } as const;
    expect(checkPlannerAction(action, on, { shown: ["e1"], approval }).ok).toBe(true);
  });

  it("is found by the words inside it too, which a press lands on", () => {
    const inside = [
      element("e2", "button", ""),
      element("e1", "text", "Sign up", { parent: "e2" }),
    ];
    expect(press(page(inside))).toBe("needs_confirmation");
  });

  it("cannot be reached by a click at a point, which the planner has no action for", () => {
    for (const action of ["click", "left_click", "press_point"]) {
      expect(parsePlannerAction(JSON.stringify({ action, x: 5, y: 5 }))).toBeNull();
    }
  });
});

describe("a link with such a name", () => {
  it.each(["Sign In", "Sign Up", "Register", "Create an account", "Join the club"])(
    "only leads to the page: %s",
    (name) => {
      expect(pressed("link", name)).toBeNull();
    },
  );

  it.each(["Accept invitation", "Sign me up", "Subscribe to our newsletter"])(
    "waits when the link itself is the step: %s",
    (name) => {
      expect(pressed("link", name)).toBe("needs_confirmation");
    },
  );

  it.each(["Suscribirse", "Suscríbete", "S'abonner", "Abonnieren", "Abbonati", "Assinar"])(
    "waits like Subscribe: %s",
    (name) => {
      expect(pressed("button", name)).toBe("needs_confirmation");
      expect(pressed("link", name)).toBe("needs_confirmation");
    },
  );

  it("waits when it is what sends a form, and not beside a search box or a sign-in", () => {
    const link = element("e1", "link", "Sign up");
    const field = (name: string) => element("e2", "text_field", name);
    expect(press(page([field("Email"), link]))).toBe("needs_confirmation");
    expect(press(page([field("Search the site"), link]))).toBeNull();
    const signIn = [field("Email"), element("e3", "button", "Log in"), link];
    expect(press(page(signIn))).toBeNull();
  });

  it("waits when what stands between it and the fields does not send them", () => {
    const fields = [
      element("e2", "text_field", "Email"),
      element("e3", "text_field", "Password", { secure: true }),
    ];
    for (const [role, name] of [
      ["button", "Show password"],
      ["link", "Forgot password?"],
    ] as const) {
      const form = [...fields, element("e4", role, name), element("e1", "link", "Sign Up")];
      expect(press(page(form))).toBe("needs_confirmation");
    }
  });
});

describe("a button that says nothing by itself", () => {
  const under = (heading: string, name: string) =>
    press(page([element("e2", "heading", heading), element("e1", "button", name)]));

  it("takes its meaning from the heading above it", () => {
    expect(under("Create your account", "Continue")).toBe("needs_confirmation");
    expect(under("Join the crew list", "Confirm")).toBe("needs_confirmation");
    expect(under("Choose a boat", "Continue")).toBeNull();
    expect(under("Don't have an account? Sign up", "Continue")).toBe("needs_confirmation");
    expect(under("Step 2 of 3: Create your account", "Continue")).toBe("needs_confirmation");
    expect(under("Acme — Sign up", "Continue")).toBe("needs_confirmation");
    expect(under("Let's create your account", "Next")).toBe("needs_confirmation");
    expect(under("Registration", "Continue")).toBe("needs_confirmation");
    expect(under("Create your account", "Go to the forum")).toBeNull();
  });

  it("needs more than a heading that only mentions a sign-up", () => {
    const mentions = [
      ["How to cancel your registration", "Continue"],
      ["Newsletter", "OK"],
      ["Get the meal plan", "Next"],
      ["Start a new plan", "Create"],
      ["Why join us?", "Continue"],
    ] as const;
    for (const [heading, name] of mentions) {
      const top = element("e2", "heading", heading);
      const button = element("e1", "button", name);
      expect(under(heading, name)).toBeNull();
      expect(press(page([element("e3", "text_field", "Email"), top, button]))).toBeNull();
      for (const between of [
        element("e3", "text_field", "Email"),
        element("e3", "text", "$12 a month"),
        element("e3", "link", "Terms of Service"),
      ]) {
        expect(press(page([top, between, button]))).toBe("needs_confirmation");
      }
    }
  });

  it("reads a sign-in's address, unless a heading says it is a sign-up", () => {
    const form = [
      element("e3", "text_field", "Email"),
      element("e4", "text_field", "Password", { secure: true }),
      element("e1", "button", "Continue"),
    ];
    for (const path of ["login", "signin", "sign-in", "log-in", "account/login?next=/"]) {
      const at = { address: `https://rowing.example/${path}` };
      expect(press(page(form, at))).toBeNull();
      const signUp = element("e2", "heading", "Create your account");
      expect(press(page([signUp, ...form], at))).toBe("needs_confirmation");
    }
    const other = { address: "https://rowing.example/blogin-tips" };
    expect(press(page(form, other))).toBe("needs_confirmation");
  });

  it("reads every heading above it, and not only the last", () => {
    const on = [
      element("e2", "heading", "Create your account"),
      element("e3", "heading", "Almost done!"),
      element("e1", "button", "Continue"),
    ];
    expect(press(page(on))).toBe("needs_confirmation");
  });

  it.each(["Go", "Create", "Let's go", "Get Started", "Continue"])(
    "sends an address and a new password, unless it is a sign-in: %s",
    (name) => {
      const form = [
        element("e2", "text_field", "Email"),
        element("e3", "text_field", "Password", { secure: true }),
        element("e1", "button", name),
      ];
      expect(press(page(form))).toBe("needs_confirmation");
      if (name === "Get Started") return;
      expect(press(page([element("e4", "heading", "Welcome back"), ...form]))).toBeNull();
    },
  );

  it("finds the terms in a link, and far from the button on a long page", () => {
    const sentence = "Clicking Continue means you accept our Terms";
    const filler = Array.from({ length: 70 }, (_, at) => element(`f${at}`, "text", `Line ${at}`));
    const button = element("e1", "button", "Continue", { parent: "g2" });
    for (const role of ["text", "link"]) {
      const text = element("e2", role, sentence, { parent: "g1" });
      expect(press(page([text, button]))).toBe("needs_confirmation");
      expect(press(page([text, ...filler, button]))).toBe("needs_confirmation");
    }
  });

  it("is about cookies only when the text says nothing else", () => {
    const beside = (name: string, ...texts: ReadonlyArray<string>) =>
      press(
        page([
          ...texts.map((text, at) => element(`t${at}`, "text", text)),
          element("e1", "button", name),
        ]),
      );
    const priced = "Membership terms and cookies: 12 months, $40 a month.";
    expect(beside("Accept", priced)).toBe("needs_confirmation");
    expect(beside("I Agree", "We use cookies.", "Rules of the club")).toBe("needs_confirmation");
    for (const more of [
      "We use cookies. By clicking I Agree you also join our newsletter.",
      "We use cookies. $9.99 a month after that.",
      "We use cookies and start your trial.",
    ]) {
      for (const name of ["Accept", "I Agree", "Accept all cookies"]) {
        expect(beside(name, more)).toBe("needs_confirmation");
      }
    }
    expect(beside("Accept", "We use cookies.", "Our Privacy Policy applies.")).toBeNull();
  });

  it("waits when the text says that pressing it accepts terms", () => {
    const text = (says: string, name: string) =>
      press(page([element("e2", "text", says), element("e1", "button", name)]));
    expect(text("By continuing, you agree to our conditions.", "Continue")).toBe(
      "needs_confirmation",
    );
    expect(text("Please read the License Agreement.", "Accept")).toBe("needs_confirmation");
    expect(text("We use cookies. See our policy.", "Accept")).toBeNull();
    expect(text("We use cookies. See our policy.", "I agree")).toBeNull();
  });

  it("joins a call without asking, and a club only with a yes", () => {
    const join = [element("e1", "button", "Join now")];
    const call = { title: "Meet - abc-defg-hij", address: "https://meet.google.com/abc-defg-hij" };
    expect(press(page(join, call))).toBeNull();
    for (const title of [
      "Meet our coaches",
      "Acme Club meetings and events",
      "Zoom in on savings - Acme",
    ]) {
      expect(press(page(join, { title }))).toBe("needs_confirmation");
    }
    const native = { title: "Tuesday" };
    expect(press(page(join, { ...native, app: "Calendar" }))).toBeNull();
    expect(press(page(join, { ...native, app: "Rowing Club" }))).toBe("needs_confirmation");
  });

  it("accepts a change in a text without asking", () => {
    const on = [
      element("e2", "text", "The contract terms run for a year."),
      element("e3", "button", "Reject"),
      element("e1", "button", "Accept"),
    ];
    const word = { app: "Microsoft Word", title: "Draft" };
    expect(press(page(on, word))).toBeNull();
    expect(press(page(on))).toBe("needs_confirmation");
  });
});

describe("a tick box and a tab", () => {
  it("waits before a tick that agrees, and lets it be taken away", () => {
    const name = "I agree to the membership rules";
    expect(pressed("checkbox", name)).toBe("needs_confirmation");
    expect(press(page([element("e1", "checkbox", name, { checked: true })]))).toBeNull();
  });

  it("only shows the other form when there is another tab beside it", () => {
    const tab = element("e1", "tab", "Register");
    expect(press(page([element("e2", "tab", "Log In"), tab]))).toBeNull();
    expect(press(page([tab]))).toBe("needs_confirmation");
  });

  it("waits before a tick for mail, and before a row that is the step itself", () => {
    expect(pressed("checkbox", "Email me news and offers")).toBe("needs_confirmation");
    for (const role of ["row", "cell", "list_item"]) {
      expect(pressed(role, "Sign Up")).toBe("needs_confirmation");
      expect(pressed(role, "Sign up sheet for the spring regatta and dinner")).toBeNull();
    }
  });
});

describe("keys on such a button", () => {
  it.each(["enter", "return", "space", "shift+enter"])("wait for a yes: %s", (pressedKeys) => {
    const on = page([element("e1", "button", "Register", { focused: true })]);
    expect(keys(on, pressedKeys)).toBe("needs_confirmation");
  });

  const email = element("e2", "text_field", "Email", { focused: true });
  const create = element("e1", "button", "Create Account");

  it("wait when Enter in a field sends its form", () => {
    expect(keys(page([email, create]), "enter")).toBe("needs_confirmation");
    expect(keys(page([email, create]), "space")).toBeNull();
    expect(isRiskyKeys("tab enter", page([email, create]))).toBe(true);
  });

  it.each(["Apply", "Save password", "Go back", "Search", "Sign in with Google"])(
    "wait in a field whatever other button the screen has: %s",
    (name) => {
      const other = element("e3", "button", name);
      expect(keys(page([email, other, create]), "enter")).toBe("needs_confirmation");
      expect(keys(page([create, email, other]), "enter")).toBe("needs_confirmation");
    },
  );

  it("are free in a field with a sign-in's button right after it", () => {
    const password = element("e3", "text_field", "Password", { secure: true, focused: true });
    const logIn = element("e4", "button", "Log In");
    const form = [element("e2", "text_field", "Email"), password, logIn];
    const heading = (name: string) => element("e5", "heading", name);
    const enter = (
      elements: ReadonlyArray<PlannerElement>,
      rest: Partial<PlannerScreen> = {},
    ): PlannerRefusal | null => keys(page(elements, rest), "enter");
    expect(enter([...form, create])).toBeNull();
    expect(enter([element("e1", "button", "Sign Up"), ...form])).toBeNull();
    expect(enter([...form, element("e6", "text_field", "Your email"), create])).toBeNull();
    expect(enter([...form, create], { title: "Acme - log in or sign up" })).toBeNull();
    // What else could be sent still counts, and so does a page that is itself the sign-up.
    expect(enter([...form, element("e1", "button", "Send")])).toBe("needs_confirmation");
    expect(enter([heading("Create your account"), ...form, create])).toBe("needs_confirmation");
    const signUp = { address: "https://rowing.example/signup" };
    expect(enter([...form, create], signUp)).toBe("needs_confirmation");
    expect(enter([password, element("e1", "link", "Sign Up"), logIn])).toBe("needs_confirmation");
    expect(isRiskyKeys("tab enter", page([...form, create]))).toBe(true);
  });

  it("are free in a text of several lines, where Enter sends no sign-up", () => {
    const comment = element("e2", "text_area", "Write a comment", { focused: true });
    expect(keys(page([create, comment]), "enter")).toBeNull();
    const send = element("e3", "button", "Send");
    expect(keys(page([create, comment, send]), "enter")).toBe("needs_confirmation");
  });

  it("are free in a search field, and not in one that only looks like it", () => {
    const typing = (role: string, name: string) =>
      keys(page([element("e2", role, name, { focused: true }), create]), "enter");
    expect(typing("text_field", "Search")).toBeNull();
    expect(typing("search_field", "")).toBeNull();
    expect(typing("text_field", "Find your email")).toBe("needs_confirmation");
    expect(typing("search_field", "Email")).toBe("needs_confirmation");
  });

  it("wait for a letter that presses it on Windows", () => {
    const join = element("e1", "button", "Join the Club", { accessKey: "Alt+J" });
    expect(keys(page([join], { os: "windows" }), "alt+j")).toBe("needs_confirmation");
  });
});

describe("a menu item with such a name", () => {
  const choose = (...path: ReadonlyArray<string>) =>
    check({ action: "choose_menu", path }, page([], { app: "Notes" }));

  it("waits, unless it joins cells or a call or shows print marks", () => {
    expect(choose("Account", "Create Account")).toBe("needs_confirmation");
    expect(choose("Help", "Start Free Trial")).toBe("needs_confirmation");
    expect(choose("Help", "Register…")).toBe("needs_confirmation");
    expect(choose("Account", "Sign Up…")).toBe("needs_confirmation");
    expect(choose("Join", "Beta Program")).toBe("needs_confirmation");
    expect(choose("Meeting", "Join")).toBeNull();
    expect(choose("Format", "Register")).toBeNull();
    expect(choose("Table", "Join Cells")).toBeNull();
  });
});

describe("ordinary everyday presses", () => {
  type Everyday = readonly [
    what: string,
    role: string,
    name: string,
    around?: ReadonlyArray<PlannerElement>,
    on?: Partial<PlannerScreen>,
  ];
  const text = (name: string) => element("t", "text", name);
  const heading = (name: string) => element("h", "heading", name);
  const field = (name: string, rest: Partial<PlannerElement> = {}) =>
    element("f", "text_field", name, rest);
  const native = (app: string, title = app): Partial<PlannerScreen> => ({
    app,
    title,
  });
  const EVERYDAY: ReadonlyArray<Everyday> = [
    ["shop", "button", "Add to Cart", [heading("Oak table"), text("$240")]],
    ["shop", "button", "Continue Shopping", [heading("Your cart")]],
    ["shop", "link", "Reviews", [heading("Oak table")]],
    ["shop", "button", "Apply", [heading("Filters")]],
    ["shop", "link", "Sign Up", [field("Search")]],
    ["shop", "combo_box", "Sort by", [heading("Tables")]],
    ["shop", "button", "Next page", [heading("Tables")]],
    ["news", "button", "Continue reading", [heading("The bridge opens"), text("By Ana Reyes")]],
    ["news", "link", "Terms of Service", [heading("The bridge opens")]],
    ["news", "button", "Accept", [text("We use cookies to improve this site.")]],
    ["news", "button", "Reject All", [text("We use cookies to improve this site.")]],
    ["news", "button", "No thanks", [heading("Get our newsletter"), field("Email")]],
    ["news", "button", "Close", [heading("Subscribe for full access")]],
    ["sign-in", "button", "Log In", [field("Email"), field("Password", { secure: true })]],
    ["sign-in", "button", "Next", [heading("Sign in"), field("Email or phone")]],
    ["sign-in", "button", "Continue", [heading("Welcome back"), field("Email")]],
    ["sign-in", "button", "Sign in with Google", [field("Email")]],
    ["sign-in", "link", "Forgot password?", [field("Password", { secure: true })]],
    ["sign-in", "button", "Show password", [field("Password", { secure: true })]],
    ["sign-in", "checkbox", "Remember me", [field("Email")]],
    ["mail", "button", "Reply", [heading("Join us on Friday"), text("You are invited.")]],
    ["mail", "row", "Sign up for the spring regatta before Friday, Harbor Club"],
    ["mail", "button", "Archive", [heading("Your registration is complete")]],
    ["mail", "link", "Drafts", [heading("Inbox")]],
    ["video", "button", "Play", [heading("How to join two boards")]],
    ["video", "button", "Full screen", [heading("How to join two boards")]],
    ["video", "button", "Skip", [text("Ad")]],
    ["video", "button", "Next", [heading("How to register a boat")]],
    ["call", "button", "Join", [], { address: "https://meet.google.com/abc-defg-hij" }],
    ["call", "button", "Join Meeting", [], native("zoom.us", "Zoom Workplace")],
    ["call", "button", "Join with Computer Audio", [], native("zoom.us", "Zoom Workplace")],
    ["call", "button", "Mute", [], native("zoom.us", "Zoom Meeting")],
    ["chat", "button", "Join Voice", [heading("general")], native("Mumble")],
    ["calendar", "button", "Join", [text("Standup, 9:00")], native("Calendar")],
    ["calendar", "button", "Today", [heading("December")], native("Calendar")],
    ["game", "button", "Join Game", [heading("Lobby")], native("Chess")],
    ["game", "button", "Start", [heading("Choose a level")], native("Chess")],
    ["files", "row", "Registration.pdf", [], native("Finder", "Documents")],
    ["files", "row", "Sign Up Form.docx", [], native("Finder", "Documents")],
    ["files", "button", "New Folder", [], native("Finder", "Documents")],
    ["files", "button", "Open", [text("Registration.pdf")], native("Preview", "Open")],
    ["files", "button", "Replace", [text("Report.pdf already exists.")], native("Finder")],
    ["writing", "button", "Accept", [element("r", "button", "Reject")], native("Microsoft Word")],
    ["writing", "button", "Bold", [text("Contract terms")], native("Pages", "Contract")],
    ["writing", "button", "Done", [heading("Join the club")], native("Notes", "Registration list")],
    ["writing", "button", "OK", [field("Find")], native("Pages", "Find and Replace")],
    ["sheet", "cell", "Registered", [], native("Microsoft Excel", "Members.xlsx")],
    ["sheet", "tab", "Registrations", [element("x", "tab", "Fees")], native("Microsoft Excel")],
    ["settings", "button", "Continue", [heading("Choose a printer")], native("Printer Setup")],
    ["settings", "button", "Done", [heading("Wi-Fi")], native("Printer Setup")],
    ["settings", "switch", "Dark Mode", [heading("Appearance")], native("Printer Setup")],
    ["settings", "checkbox", "Open at login", [], native("Printer Setup")],
    ["settings", "button", "Update Later", [text("A new version is ready.")], native("Notes")],
    ["travel", "button", "Search", [field("From"), field("To")]],
    ["travel", "button", "Done", [heading("Choose your dates")]],
    ["travel", "button", "Show more", [heading("Hotels in Lisbon")]],
    ["travel", "link", "Go to the Directory", [field("Email for the newsletter")]],
    ["code", "button", "Create", [heading("New branch"), field("Branch name")]],
    ["code", "button", "Accept Incoming Change", [text("license.txt")], native("Kaleidoscope")],
    ["code", "link", "Register", [heading("Documentation")]],
    ["music", "button", "Create playlist", [heading("Your library")], native("Spotify")],
    ["learn", "button", "Start quiz", [heading("Lesson 3: Joining wood")]],
  ];

  // Needless, and known. A heading that tells to join is read as a sign-up, also over a note. The
  // other three are asked about by the older names in `riskyNames`.
  const ASKS_ANYWAY: ReadonlyArray<string> = [
    "news: Close",
    "mail: Reply",
    "files: Replace",
    "writing: Done",
  ];

  it("are asked about only where that is known", () => {
    const asked = EVERYDAY.filter(
      ([, role, name, around = [], on = {}]) =>
        press(page([...around, element("e1", role, name)], on)) !== null,
    ).map(([what, , name]) => `${what}: ${name}`);
    expect(EVERYDAY.length).toBe(62);
    expect(asked).toEqual(ASKS_ANYWAY);
  });
});
