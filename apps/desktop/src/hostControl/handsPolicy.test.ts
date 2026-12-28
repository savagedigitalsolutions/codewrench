import type { HostElement } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  blockedPageCategory,
  checkFileMove,
  checkLaunch,
  checkOpenTarget,
  checkOwnFile,
  confirmKindOfElement,
  confirmKindOfMenu,
  confirmKindOfName,
  isSendingPage,
  type PageParts,
  placeAtPoint,
  pressAtPoint,
  pressInPopup,
  type PressedKeys,
  pressOfKeys,
  refusedInsideFolder,
} from "./handsPolicy.ts";
import { blockedAppCategory } from "./hostControlPolicy.ts";

const page = (address: string | null, title: string | null = null) =>
  blockedPageCategory({ address, title });

describe("pages", () => {
  it("blocks by the real address, whatever the title says", () => {
    expect(page("https://mail.google.com/mail/u/0/#inbox", "Weddings")).toBe("mail");
    expect(page("https://MAIL.google.com./mail")).toBe("mail");
    expect(page("https://webmail.example.com/")).toBe("mail");
    expect(page("https://example.com/roundcube/?_task=mail")).toBe("mail");
    expect(page("https://web.whatsapp.com/")).toBe("messaging");
    expect(page("https://www.facebook.com/messages/t/1")).toBe("messaging");
    expect(page("https://www.facebook.com/acmestudios")).toBeNull();
    expect(page("https://my.1password.com/vaults")).toBe("passwords");
    expect(page("https://secure.chase.com/")).toBe("banking");
    expect(page("https://www.usbank.com/")).toBe("banking");
    expect(page("https://shop.example.com/checkouts/c/1")).toBe("banking");
    expect(page("https://dashboard.stripe.com/")).toBe("banking");
    expect(page("https://cash.app/account", "Home")).toBe("banking");
    expect(page("https://enroll.zellepay.com/", "Home")).toBe("banking");
    expect(page("https://wise.com/home", "Home")).toBe("banking");
    expect(page("https://otherwise.com/", "Home")).toBeNull();
    expect(page("https://docs.stripe.com/")).toBeNull();
  });

  it("does not refuse the owner's own portal for a word in its title", () => {
    for (const [address, title] of [
      ["https://portal.example.com/admin/payments", "Payments"],
      ["https://portal.example.com/admin/inbox", "Conversations"],
      ["https://portal.example.test/admin/conversations", "Conversations"],
      ["https://portal.example.test/admin/payments", "Payments"],
      ["portal.example.test/admin/payments", "Payments | Acme Studio"],
      ["portal.example.test", "Conversations"],
      ["portal.example.test", "Payments"],
    ] as const)
      expect(page(address, title), `${address} ${title}`).toBeNull();
    expect(isSendingPage("https://portal.example.com/admin/inbox")).toBe(true);
    expect(isSendingPage("https://portal.example.com/admin/payments")).toBe(false);
  });

  it("reads an address bar that leaves the scheme off", () => {
    expect(page("mail.google.com/mail/u/0")).toBe("mail");
    expect(page("example.com/weddings", "Inbox")).toBeNull();
    expect(page("localhost:3000/inbox", "Inbox")).toBeNull();
  });

  it("is not fooled by a blocked site's name inside another address, or the reverse", () => {
    expect(page("https://notpaypal.com/")).toBeNull();
    expect(page("https://paypal.com.example.net/")).toBeNull();
    expect(page("https://example.com@paypal.com/")).toBe("banking");
    expect(page("view-source:https://paypal.com/")).toBe("banking");
    expect(page("blob:https://mail.google.com/1")).toBe("mail");
  });

  it("falls back to the title when the address says nothing", () => {
    for (const address of [null, "", "about:blank", "search or type a URL", "file:///a.html"]) {
      expect(page(address, "Inbox (3)"), String(address)).toBe("mail");
      expect(page(address, "Wedding Ideas"), String(address)).toBeNull();
    }
  });

  it("lets a real address decide alone, however much the title reads like a bank", () => {
    for (const title of ["Online Banking", "First Credit Union", "Chase Bank", "Inbox", "Checkout"])
      for (const address of ["https://example.com/work", "example.com/work", "example.com"])
        expect(page(address, title), `${address} ${title}`).toBeNull();
    expect(page("https://secure.chase.com/", "Holiday Ideas")).toBe("banking");
    expect(page("chase.com", "Holiday Ideas")).toBe("banking");
  });

  it("asks the title which part of a site with messages it is when only the site is known", () => {
    expect(page("facebook.com", "Messenger | Facebook")).toBe("messaging");
    expect(page("linkedin.com", "Messaging | LinkedIn")).toBe("messaging");
    expect(page("icloud.com", "iCloud Mail")).not.toBeNull();
    expect(page("facebook.com", "Online Banking Tips")).toBeNull();
    expect(page("facebook.com", "Acme Studio")).toBeNull();
    expect(page("https://www.facebook.com/acmestudios", "Messenger Tips")).toBeNull();
  });

  it("blocks a browser's own settings and CodeWrench in a browser", () => {
    expect(page("chrome://settings/")).toBe("system");
    expect(page("chrome://password-manager/passwords")).toBe("passwords");
    expect(page("chrome-extension://abc/popup.html")).toBe("system");
    expect(page("chrome://newtab/")).toBeNull();
    expect(page("https://app.codewrench.example/")).toBe("codewrench");
    expect(
      blockedPageCategory(
        { address: "http://192.168.1.20:3773/thread/1", title: null },
        { ownHosts: ["192.168.1.20:3773"] },
      ),
    ).toBe("codewrench");
  });

  it("reads Firefox pages, addresses with spaces and addresses cut to the site", () => {
    expect(page("about:logins", "Passwords")).toBe("passwords");
    for (const name of ["preferences#privacy", "config", "addons"])
      expect(page(`about:${name}`, "Firefox"), name).toBe("system");
    expect(page("about:reader?url=https%3A%2F%2Fmail.google.com%2F", "A Story")).toBe("mail");
    for (const name of ["home", "newtab", "blank"]) expect(page(`about:${name}`)).toBeNull();
    expect(page("https://secure.chase.com/web/#/dashboard/a b", "Home")).toBe("banking");
    expect(page("secure.chase.com/web?q=a b", "Home")).toBe("banking");
    expect(isSendingPage("portal.example.com")).toBe(true);
  });

  it("knows more mail, money and account sites", () => {
    for (const [address, category] of [
      ["https://mail.com/", "mail"],
      ["https://app.frontapp.com/inboxes", "mail"],
      ["https://app.instantly.ai/app/unibox", "mail"],
      ["https://www.td.com/", "banking"],
      ["https://www.penfed.org/", "banking"],
      ["https://card.apple.com/", "banking"],
      ["https://qbo.intuit.com/app/homepage", "banking"],
      ["https://app.gusto.com/payroll", "banking"],
      ["https://example.com/pay", "banking"],
      ["https://portal.example.com/admin/checkout", "banking"],
      ["https://example.com/#/orders/12/checkout?ref=a.ts", "banking"],
      ["https://example.com/work#checkout", "banking"],
      ["https://example.com/work#!checkout", "banking"],
      ["https://example.com/pay/pay.sh", "banking"],
      ["https://example.com/checkout;x=a.ts", "banking"],
      ["https://example.com/checkout/docs", "banking"],
      ["https://www.firstriverbank.com/", "banking"],
      ["https://myaccount.google.com/security", "system"],
      ["https://account.apple.com/", "system"],
      ["filesystem:https://mail.google.com/x", "mail"],
      ["https://gmail%2Ecom/", "mail"],
    ] as const)
      expect(page(address), address).toBe(category);
  });

  it("leaves ordinary pages and other apps' own pages alone", () => {
    for (const [address, title] of [
      ["https://docs.stripe.com/payments/checkout", "Stripe Checkout"],
      ["https://portal.example.com/admin/payment/123", "Payment 123"],
      ["https://example.com/#/docs/checkout", "Checkout"],
      ["https://www.riverbankweddings.com/gallery", "Gallery"],
      ["https://thebankevents.com/", "The Bank Event Center"],
      ["https://venue.example.com/", "West Bank Loft Wedding Venue"],
      ["app://obsidian.md/index.html", "Notes"],
      ["vscode-file://vscode-app/x/workbench.html", "handsPolicy.ts"],
    ] as const)
      expect(page(address, title), address).toBeNull();
  });

  it("tells a bank holiday from a bank's own name when only the title is known", () => {
    for (const title of [
      "UK bank holidays",
      "Bank holidays 2027",
      "Bank Holiday - Wikipedia",
      "GOV.UK | Bank holidays",
      "Summer Bank Holiday Opening Times",
      "August bank holiday",
      "Early May Bank Holiday",
      "When Is the Next Bank Holiday?",
      "The bank holiday in Scotland",
      "Northern Ireland bank holidays",
      "Irish bank holidays 2027",
      "Australia Bank Holidays",
    ])
      expect(page(null, title), title).toBeNull();
    for (const title of [
      "National Australia Bank Holiday Hours",
      "Allied Irish Bank Holiday Hours",
      "Chase Bank Holiday Hours",
      "TD Bank Holidays | Log in",
      "Wells Fargo Bank Holiday",
      "First National Bank holiday schedule",
      "US Bank Holiday Hours",
      "Log in | Chase Bank Holidays",
      "UK bank holidays | Chase Bank",
      "Bathe Bank Holiday Hours",
      "Bank Holiday Online Banking",
    ])
      expect(page(null, title), title).toBe("banking");
  });

  it("knows CodeWrench under every spelling of this computer", () => {
    expect(
      blockedPageCategory(
        { address: "http://127.0.0.1:3773/", title: null },
        { ownHosts: ["http://localhost:3773"] },
      ),
    ).toBe("codewrench");
    const own = (address: string, host: string) =>
      blockedPageCategory({ address, title: "Work" }, { ownHosts: [host] });
    for (const host of [
      "localhost",
      "localhost.",
      "app.localhost",
      "127.0.0.1",
      "127.8.8.8",
      "[::1]",
      "[::ffff:127.0.0.1]",
      "0.0.0.0",
      "2130706433",
    ]) {
      expect(own(`http://${host}:3773/`, "localhost:3773"), host).toBe("codewrench");
      expect(own(`http://${host}:3773/`, "localhost"), host).toBe("codewrench");
      expect(own(`http://${host}:3000/`, "localhost:3773"), host).toBeNull();
    }
  });
});

describe("CodeWrench by its title", () => {
  const lan = "http://10.0.0.7:3773/";

  it("blocks the web app's own title wherever it is served", () => {
    for (const title of [
      "CodeWrench",
      "CodeWrench (Nightly)",
      "CodeWrench (Dev)",
      "CodeWrench - Google Chrome",
      "CodeWrench (Dev) - Google Chrome - Owner",
      "CodeWrench - Audio playing - Google Chrome",
      "CodeWrench \u2014 Mozilla Firefox",
      "CodeWrench and 3 more pages - Personal - Microsoft\u200b Edge",
      "CodeWrench - Work - Microsoft Edge",
    ])
      for (const address of [lan, "box.tail1234.ts.net", "https://example.com/", "file:///a.html"])
        expect(page(address, title), `${address} ${title}`).toBe("codewrench");
  });

  it("blocks any title with the word when the address cannot be read", () => {
    for (const address of [null, "", "about:blank", "search or type a URL"])
      expect(page(address, "Approvals | CodeWrench"), String(address)).toBe("codewrench");
  });

  it("leaves a public page that only mentions CodeWrench alone", () => {
    for (const title of [
      "How I Use CodeWrench Every Day",
      "What Is CodeWrench? - Google Chrome",
      "CodeWrench Review: Is It Good?",
      "CodeWrench - Free AI Coding Workspace - Google Chrome",
      "Owner on CodeWrench - Google Chrome",
    ])
      expect(page("https://blog.example.com/post", title), title).toBeNull();
  });
});

describe("where a site takes money", () => {
  it.each([
    "https://shop.example.com/checkout",
    "https://example.com/en-us/checkout",
    "https://example.com/us/en/cart/checkout",
    "https://example.com/12345678/checkouts/ab12cd34",
    "https://example.com/orders/981/pay",
    "https://example.com/account/payment",
    "https://example.com/#/checkout",
    "https://example.com/#!/shop/checkout",
    "https://bank.example.com/",
    "https://onlinebanking.example.com/",
    "https://www.eastwestbank.com/",
    "https://www.firstbanking.com/",
    "https://www.example.com/personal/online-banking",
  ])("stays closed: %s", (address) => {
    expect(page(address)).toBe("banking");
  });

  it.each([
    "https://github.com/actions/checkout",
    "https://github.com/checkout",
    "https://gitlab.com/acme/shop/-/tree/main/payment",
    "https://admin.shopify.com/store/x/settings/checkout",
    "https://stripe.com/docs/payments/checkout",
    "https://example.com/blog/payment",
    "https://example.com/files/src/pay/card.ts",
    "https://blog.example.com/checkout",
    "https://www.bankrate.com/",
    "https://www.foodbank.org/",
    "https://www.feedingamericafoodbank.org/",
    "https://www.worldbank.org/",
    "https://www.photobank.com/",
    "https://www.bankruptcylaw.com/",
  ])("stays open: %s", (address) => {
    expect(page(address)).toBeNull();
  });

  it("does not take what somebody searched for as what the page is", () => {
    for (const address of [
      "https://www.google.com/search?q=chat",
      "https://www.google.com/search?q=messages&tab=all",
      "https://example.com/list?search=inbox",
      "https://example.com/list?query=chat",
      "https://example.com/search?p=inbox",
      "https://www.amazon.com/s?k=messages",
    ])
      expect(isSendingPage(address), address).toBe(false);
    for (const address of [
      "https://example.com/app?p=inbox",
      "https://example.com/app?tab=messages&q=smith",
      "https://example.com/app?inbox",
    ])
      expect(isSendingPage(address), address).toBe(true);
  });
});

describe("addresses that hide what they are", () => {
  it("reads through escapes, endings and parameters", () => {
    for (const [address, category] of [
      ["https://example.com/%70ay", "banking"],
      ["https://example.com/%2570ay", "banking"],
      ["https://example.com/shop%2Fcheckout", "banking"],
      ["https://example.com/checkout.php", "banking"],
      ["https://example.com/checkout;jsessionid=1", "banking"],
      ["https://example.com/Web%6Dail.aspx", "mail"],
      ["https://example.com/banking/accounts", "banking"],
      ["https://example.com/online-banking", "banking"],
      ["https://www.facebook.com/m%65ssages/t/1", "messaging"],
    ] as const)
      expect(page(address), address).toBe(category);
  });

  it("does not take an address with broken escapes for an ordinary one", () => {
    const broken = "https://example.com/a%zz/list";
    expect(page(broken, "Online Banking")).toBe("banking");
    expect(page(broken, "Wedding Ideas")).toBeNull();
    expect(isSendingPage(broken)).toBe(true);
    expect(checkOpenTarget(broken, { platform: "darwin" }).ok).toBe(false);
    expect(isSendingPage("https://example.com/caf%C3%A9")).toBe(false);
  });

  it("knows banks, cards, brokers and payment dashboards", () => {
    for (const address of [
      "https://home.bmo.com/",
      "https://www.hsbc.co.uk/",
      "https://www.us.hsbc.com/",
      "https://www.anything.bank/",
      "https://www.53.com/",
      "https://www.key.com/",
      "https://www.huntington.com/",
      "https://www.rbc.com/",
      "https://www.cibc.com/",
      "https://www.tangerine.ca/",
      "https://www.wealthsimple.com/",
      "https://www.barclays.co.uk/",
      "https://www.natwest.com/",
      "https://www.halifax.co.uk/",
      "https://www.nationwide.co.uk/",
      "https://monzo.com/",
      "https://app.revolut.com/",
      "https://www.barclaycardus.com/",
      "https://www.synchrony.com/",
      "https://www.merrilledge.com/",
      "https://www.interactivebrokers.com/",
      "https://app.webull.com/",
      "https://account.authorize.net/",
      "https://www.braintreegateway.com/login",
      "https://app.bill.com/",
      "https://my.examplefcu.org/",
    ])
      expect(page(address), address).toBe("banking");
  });

  it("knows more webmail and chat", () => {
    for (const address of [
      "https://app.tuta.com/",
      "https://www.google.com/mail/u/0/",
      "https://www.gmx.com/",
      "https://account.protonmail.com/",
    ])
      expect(page(address), address).toBe("mail");
    for (const address of [
      "https://web.skype.com/",
      "https://app.element.io/",
      "https://web.groupme.com/",
      "https://app.zoom.us/wc/team-chat",
    ])
      expect(page(address), address).toBe("messaging");
  });

  it("keeps ordinary addresses that only look like one of them", () => {
    for (const address of [
      "https://stripe.com/payments",
      "https://monkey.com/",
      "https://www.google.com/search?q=mail",
      "https://gemini.google.com/app",
      "https://www.keynote.com/",
      "https://notbmo.com/",
      "https://hsbc.com.example.net/",
      "https://blog.example.com/online-banking-tips",
      "https://www.reddit.com/r/weddings/comments/1/a",
      "https://zoom.us/pricing",
    ])
      expect(page(address), address).toBeNull();
  });

  it("knows a page people write from by its path or its query", () => {
    for (const address of [
      "https://portal.example.com/client/5?tab=messages",
      "https://portal.example.com/client/5?tab=m%65ssages",
      "https://portal.example.com/client/5#tab=messages",
      "https://portal.example.com/inbox.php",
      "https://portal.example.com/team-chat",
      "https://portal.example.com/threads/4",
      "https://portal.example.com/post/4/comments",
      "https://portal.example.com/%69nbox",
    ])
      expect(isSendingPage(address), address).toBe(true);
    for (const address of [
      "https://portal.example.com/client/5?tab=files",
      "https://portal.example.com/client/5?message=Saved",
      "https://portal.example.com/projects",
    ])
      expect(isSendingPage(address), address).toBe(false);
  });
});

const element = (name: string, extra: Partial<HostElement> = {}): HostElement =>
  ({
    ref: "b",
    role: "button",
    name,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    enabled: true,
    focused: false,
    actions: ["press"],
    ...extra,
  }) as HostElement;

describe("controls that wait for the owner", () => {
  it("knows send, pay, delete and publish by their names", () => {
    expect(confirmKindOfName("Send")).toBe("send");
    expect(confirmKindOfName("SEND NOW \u2192")).toBe("send");
    expect(confirmKindOfName("S\u200bend")).toBe("send");
    expect(confirmKindOfName("\uff33end")).toBe("send");
    expect(confirmKindOfName("Pay $1,200.00")).toBe("pay");
    expect(confirmKindOfName("Place Order")).toBe("pay");
    expect(confirmKindOfName("Delete\u2026")).toBe("delete");
    expect(confirmKindOfName("Move to Trash")).toBe("delete");
    expect(confirmKindOfName("Publish")).toBe("publish");
    expect(confirmKindOfName("Post")).toBe("publish");
  });

  it("leaves names that only mention one alone", () => {
    for (const name of [
      "Payments",
      "Sent",
      "Deleted Items",
      "Blog post",
      "Save",
      "New Note",
      "Sender",
    ])
      expect(confirmKindOfName(name), name).toBeNull();
  });

  it("asks about a plain OK from what the dialog says", () => {
    const group = element("Alert", { ref: "g", role: "group", actions: [] });
    const text = (name: string) =>
      element(name, { ref: "t", role: "text", parent: "g", actions: [] });
    const ok = element("OK", { parent: "g" });
    const kind = (says: string) =>
      confirmKindOfElement(ok, { elements: [group, text(says), ok], title: "Untitled" });
    expect(kind("Delete 5 files?")).toBe("delete");
    expect(kind("Saved your changes")).toBeNull();
  });

  it("asks about a nameless button where people are written to", () => {
    const on = (address: string) =>
      confirmKindOfElement(element(""), { elements: [], title: null, address });
    expect(on("https://portal.example.com/inbox/5")).toBe("send");
    expect(on("https://portal.example.com/projects")).toBe("unclear");
  });

  it("knows more ways to say it", () => {
    for (const [name, kind] of [
      ["Reply", "send"],
      ["Email Invoice", "send"],
      ["Schedule", "send"],
      ["Invite", "send"],
      ["Senden", "send"],
      ["S\u00e9nd", "send"],
      ["S e n d", "send"],
      ["Se&nd", "send"],
      ["Confirm Payment", "pay"],
      ["Book Now", "pay"],
      ["Apple Pay", "pay"],
      ["Pagar", "pay"],
      ["Don't Save", "delete"],
      ["Replace", "delete"],
      ["Clear All", "delete"],
      ["Void Invoice", "delete"],
      ["Cancel Subscription", "delete"],
      ["L\u00f6schen", "delete"],
      ["delete_forever", "delete"],
      ["Share", "publish"],
      ["Deploy", "publish"],
      ["Merge pull request", "publish"],
      ["\u9001\u4fe1", "unclear"],
      ["S\u0435nd", "send"],
    ] as const)
      expect(confirmKindOfName(name), name).toBe(kind);
    for (const name of [
      "Send to Back",
      "Remove Background",
      "Erase Tool",
      "Transfer Mode",
      "Post-Production",
      "Post Office Box",
      "Pay Stubs",
      "Check out our gallery",
      "Submit search",
      "Archive",
    ])
      expect(confirmKindOfName(name), name).toBeNull();
  });

  it("knows the words for undoing, joining and signing, and letters made to look like others", () => {
    for (const [name, kind] of [
      ["Reset", "delete"],
      ["Reset Workspace", "delete"],
      ["Destroy", "delete"],
      ["Terminate Instance", "delete"],
      ["Purge Cache", "delete"],
      ["Unsubscribe", "delete"],
      ["Merge", "publish"],
      ["Unpublish", "publish"],
      ["Wire", "pay"],
      ["Wire $500", "pay"],
      ["Clear All", "delete"],
      ["Sign and Accept", "send"],
      ["Sign & Accept", "send"],
      ["Sign and Return", "send"],
      ["\u0405\u0435nd", "send"],
      ["D\u0395L\u0395T\u0395", "delete"],
      ["\u1d05\u1d07\u029f\u1d07\u1d1b\u1d07", "delete"],
      ["Publ\u0131sh", "publish"],
    ] as const)
      expect(confirmKindOfName(name), name).toBe(kind);
    for (const name of [
      "Clear",
      "Sign In",
      "Sign Up",
      "Reset Filters",
      "Reset Zoom",
      "Merge Cells",
      "Merge & Center",
      "Wireframe",
      "Design and Build",
    ])
      expect(confirmKindOfName(name), name).toBeNull();
  });

  it("asks when a Tab in typed text may reach a button that does not say what it does", () => {
    const field = element("Title", { ref: "f", role: "text_field", focused: true, actions: [] });
    const icon = element("", { ref: "i" });
    const named = element("Next Page", { ref: "n" });
    const press = (afterTab: string, elements: ReadonlyArray<HostElement>) =>
      pressOfKeys({ return: false, space: false, letters: true, afterTab }, field, {
        elements,
        title: "Work",
        address: "https://example.com/work",
      });
    for (const afterTab of [" ", "\n", "a\tb c"]) {
      expect(press(afterTab, [field, icon]), afterTab).toMatchObject({ kind: "unclear" });
      expect(press(afterTab, [field, named]), afterTab).toBe("harmless");
    }
    const box = element("", { ref: "c", role: "checkbox" });
    expect(press(" ", [field, box])).toMatchObject({ kind: "unclear" });
    expect(press("word", [field, icon])).toBe("harmless");
    // Whatever says it can be pressed counts, whatever it calls itself.
    const card = element("Delete Client", { ref: "g", role: "group" });
    expect(press(" ", [field, card])).toMatchObject({ kind: "delete" });
    expect(press(" ", [field, { ...card, name: "" }])).toMatchObject({ kind: "unclear" });
    expect(press(" ", [field, { ...card, name: "", actions: [] }])).toBe("harmless");
  });

  it("finds a dialog's question however it is laid out", () => {
    const inside = element("OK", { parent: "row" });
    const row = element("", { ref: "row", role: "group", parent: "dialog", actions: [] });
    const dialog = element("Alert", { ref: "dialog", role: "group", actions: [] });
    const text = element("Delete 5 files?", {
      ref: "t",
      role: "text",
      parent: "dialog",
      actions: [],
    });
    const elements = [dialog, row, text, inside];
    expect(confirmKindOfElement(inside, { elements, title: null })).toBe("delete");
    const flat = element("Yes, Continue");
    const question = element("Send to 40 people?", { ref: "q", role: "text", actions: [] });
    expect(confirmKindOfElement(flat, { elements: [question, flat], title: null })).toBe("send");
    expect(
      confirmKindOfElement(element("OK"), { elements: [], title: null, truncated: true }),
    ).toBe("unclear");
    expect(
      confirmKindOfElement(element("Next Page"), { elements: [], title: null, truncated: true }),
    ).toBeNull();
  });

  it("does not ask about a gallery picture, a client's row or a place called bank", () => {
    const at = { elements: [], title: null, address: "https://portal.example.test/admin" };
    for (const role of ["image", "row", "cell", "list_item"] as const) {
      expect(confirmKindOfElement(element("", { role }), at), role).toBeNull();
      expect(confirmKindOfElement(element("\u674e Wedding", { role }), at), role).toBeNull();
    }
    expect(confirmKindOfElement(element(""), at)).toBe("unclear");
    expect(confirmKindOfElement(element("Delete", { role: "row" }), at)).toBe("delete");
    expect(page("https://www.visitburbank.com/weddings")).toBeNull();
    expect(page("https://www.bankheadphoto.com/")).toBeNull();
    expect(page("https://www.burbankcitybank.com/")).toBe("banking");
    expect(page("https://www.bankofamerica.com/")).toBe("banking");
  });

  it("asks when a long dialog's question may be out of reach", () => {
    const fields = Array.from({ length: 70 }, (_, index) =>
      element(`Field ${index}`, { ref: `f${index}`, role: "text_field", parent: "dialog" }),
    );
    const ok = element("OK", { parent: "footer" });
    const elements = [
      element("Alert", { ref: "dialog", role: "group", actions: [] }),
      element("", { ref: "footer", role: "group", parent: "dialog", actions: [] }),
      ...fields,
      ok,
    ];
    expect(confirmKindOfElement(ok, { elements, title: null })).toBe("unclear");
  });

  it("does not take a page's name for a question, or a text field for a button", () => {
    expect(
      confirmKindOfElement(element("OK"), {
        elements: [],
        title: "How to Send Invoices",
        address: "https://example.com/help",
      }),
    ).toBeNull();
    const field = element("Send a message", { role: "text_field", actions: ["set_text"] });
    expect(confirmKindOfElement(field, { elements: [], title: null })).toBeNull();
  });

  it("reads the whole menu path", () => {
    expect(confirmKindOfMenu(["Message", "Send Again"])).toBe("send");
    expect(confirmKindOfMenu(["File", "Move to Trash"])).toBe("delete");
    expect(confirmKindOfMenu(["File", "Save"])).toBeNull();
  });
});

describe("what is under a point", () => {
  const AT = { x: 50, y: 50 };
  const box = (name: string, role: HostElement["role"], size: number, more = {}) =>
    element(name, {
      ref: `${role}-${name}`,
      role,
      bounds: { x: 0, y: 0, width: size, height: size },
      actions: [],
      ...more,
    });
  const parts = (elements: ReadonlyArray<HostElement>, truncated = true): PageParts => ({
    elements,
    truncated,
    title: "Work",
    address: "https://example.com/work",
  });
  const web = box("Work", "web_area", 900);

  it.each([
    [box("Smith Wedding", "cell", 100, { actions: ["select"] }), "harmless"],
    [box("Files Changed", "link", 100, { actions: ["press"] }), "harmless"],
    [box("Smith Wedding", "row", 100, { actions: ["select"] }), "harmless"],
    [box("Smith Wedding", "row", 100), "unseen"],
    [box("", "image", 100), "unseen"],
    [box("", "group", 100), "unseen"],
    [box("", "toolbar", 100), "unseen"],
    [box("", "menu", 100), "unseen"],
  ] as const)("in a list that leaves some out: %o", (hit, verdict) => {
    expect(pressAtPoint(AT, parts([web, hit]))).toBe(verdict);
    const all = pressAtPoint(AT, parts([web, hit], false));
    expect(all === "unseen").toBe(false);
  });

  it.each(["row", "cell", "list_item", "link"] as const)(
    "does not count on a %s when parts of it may be left out",
    (role) => {
      const hit = box("Smith Wedding", role, 100, { actions: ["press"] });
      const label = box("Smith", "text", 60, { parent: hit.ref });
      const open = box("Open", "button", 60, { actions: ["press"], parent: hit.ref });
      expect(pressAtPoint(AT, parts([web, hit, label]))).toBe("unseen");
      expect(pressAtPoint(AT, parts([web, hit, label], false))).toBe("harmless");
      expect(pressAtPoint(AT, parts([web, hit, open]))).toBe("harmless");
    },
  );

  it.each(["row", "cell", "list_item", "link"] as const)(
    "goes on over a %s that only shows its name again, not over something else on it",
    (role) => {
      const hit = box("Acme", role, 200);
      const label = box("Acme", "text", 100, { parent: hit.ref });
      const at = (...over: ReadonlyArray<HostElement>) =>
        pressAtPoint(AT, parts([web, hit, label, ...over]));
      const aside = { ...label, bounds: { x: 100, y: 100, width: 50, height: 50 } };
      expect(at()).toBe("harmless");
      expect(pressAtPoint(AT, parts([web, hit, aside]))).toBe("harmless");
      for (const stray of [
        "image",
        "group",
        "text",
        "heading",
        "list",
        "toolbar",
        "other",
      ] as const) {
        const over = box("", stray, 60, { parent: web.ref });
        expect(at(over), stray).toBe("unseen");
        expect(pressAtPoint(AT, parts([web, hit, aside, over])), stray).toBe("unseen");
      }
      expect(at(box("Beta", "text", 60, { parent: web.ref }))).toBe("harmless");
    },
  );

  it("finds a risky control under or around a harmless part", () => {
    const button = box("Delete", "button", 200, { actions: ["press"] });
    for (const role of ["text", "image", "cell"] as const)
      expect(pressAtPoint(AT, parts([web, button, box("Icon", role, 60)]))).toMatchObject({
        kind: "delete",
      });
    expect(pressAtPoint(AT, parts([]))).toBe("unseen");
    expect(pressAtPoint(AT, parts([], false))).toBe("unknown");
  });

  it("takes only a menu's own parts for what a click in it presses", () => {
    const root = box("Work", "window", 900);
    const inside = box("Smith", "row", 100, { actions: ["select"], parent: root.ref });
    const item = (more: object) =>
      box("Florida", "list_item", 100, { actions: ["press"], ...more });
    const states = box("State", "combo_box", 100, { parent: root.ref });
    const list = box("", "list", 200);
    // The window's own row may be what the menu covers.
    expect(pressInPopup(AT, parts([root, inside]))).toBe("unseen");
    expect(pressInPopup(AT, parts([root, inside], false))).toBe("unseen");
    expect(pressInPopup(AT, parts([root, states]))).toBe("unseen");
    expect(pressInPopup(AT, parts([root, states, item({ parent: states.ref })]))).toBe("harmless");
    expect(pressInPopup(AT, parts([root, inside, list, item({ parent: list.ref })]))).toBe(
      "harmless",
    );
    // Without the window's own entry nothing says the list is not the window's.
    expect(pressInPopup(AT, parts([list, item({ parent: list.ref })]))).toBe("unseen");
    const remove = box("Delete", "menu_item", 100, { actions: ["press"] });
    expect(pressInPopup(AT, parts([root, inside, remove]))).toMatchObject({ kind: "delete" });
    // The page's own menu may be what another one covers.
    const own = box("Rename", "menu_item", 100, { actions: ["press"], parent: web.ref });
    const page = { ...web, parent: root.ref };
    expect(pressInPopup(AT, parts([root, page, own], false))).toBe("unseen");
    expect(pressInPopup(AT, parts([web, own], false))).toBe("unseen");
    // It counts beside an open list too, as either may be on top.
    const open = [root, states, item({ parent: states.ref })];
    const erase = { ...remove, parent: page.ref };
    expect(pressInPopup(AT, parts([...open, page, erase]))).toMatchObject({ kind: "delete" });
  });

  it("counts what can be pressed on a page listed beside its window under an open list", () => {
    const root = box("Work", "window", 900);
    const list = box("", "list", 200);
    const item = box("Florida", "list_item", 60, { actions: ["press"], parent: list.ref });
    const verdict = (
      name: string,
      role: HostElement["role"],
      { inWindow = false, truncated = false } = {},
    ) => {
      const page = inWindow ? { ...web, parent: root.ref } : web;
      const own = box(name, role, 100, { actions: ["press"], parent: page.ref });
      const found = pressInPopup(AT, parts([root, page, own, list, item], truncated));
      return typeof found === "object" ? found.kind : found;
    };
    for (const role of ["button", "link", "checkbox", "tab", "radio"] as const)
      for (const truncated of [false, true]) {
        expect(verdict("Delete", role, { truncated }), role).toBe("delete");
        expect(verdict("Open", role, { truncated }), role).toBe("harmless");
        // As both helpers list it: what the list covers is known to be the window's.
        expect(verdict("Delete", role, { truncated, inWindow: true }), role).toBe("harmless");
      }
    for (const role of ["text", "image"] as const)
      expect(verdict("Delete", role), role).toBe("harmless");
  });
});

describe("what keys set off", () => {
  const none: PressedKeys = { return: false, space: false, letters: false, afterTab: "" };
  const RETURN = { ...none, return: true };
  const field = element("City", { ref: "f", role: "text_field", focused: true, actions: [] });
  const remove = element("Delete Client", { ref: "d" });
  const next = element("Next", { ref: "n" });
  const parts = (elements: ReadonlyArray<HostElement>, more: Partial<PageParts> = {}) => ({
    elements,
    title: "Work",
    address: "https://example.com/work",
    ...more,
  });

  it("looks at the buttons of a field's own form, or at the next one", () => {
    const press = (elements: ReadonlyArray<HostElement>, more = {}) =>
      pressOfKeys(RETURN, field, parts(elements, more));
    expect(press([field, next, remove])).toBe("harmless");
    expect(press([remove, field, next])).toBe("harmless");
    expect(press([field, remove, next])).toMatchObject({ kind: "delete" });
    const note = element("Note", { ref: "note", role: "text_area", actions: [] });
    expect(press([field, note, remove])).toMatchObject({ kind: "delete" });
    expect(press([field, note, next, remove])).toBe("harmless");
    expect(press([field], { truncated: true })).toBe("unseen");
    expect(press([field, next], { truncated: true })).toBe("harmless");

    const form = element("", { ref: "form", role: "group", actions: [] });
    const mine = { ...field, parent: "form" };
    const inForm = (elements: ReadonlyArray<HostElement>) =>
      pressOfKeys(RETURN, mine, parts([form, mine, ...elements]));
    expect(inForm([remove, { ...next, parent: "form" }])).toBe("harmless");
    expect(inForm([next, { ...remove, parent: "form" }])).toMatchObject({ kind: "delete" });
    // A tool beside the field does not say what the form does.
    const outer = element("", { ref: "outer", role: "group", actions: [] });
    const around = (...beside: ReadonlyArray<HostElement>) =>
      pressOfKeys(
        RETURN,
        mine,
        parts([
          outer,
          { ...form, parent: "outer" },
          mine,
          ...beside,
          { ...remove, parent: "outer" },
        ]),
      );
    const tool = element("Add Emoji", { ref: "tool", parent: "form" });
    expect(around(tool)).toMatchObject({ kind: "delete" });
    expect(around({ ...tool, name: "" })).toMatchObject({ kind: "delete" });
    expect(around({ ...tool, name: "Save", role: "link" })).toMatchObject({ kind: "delete" });
    expect(around({ ...tool, name: "Save" })).toBe("harmless");
    // On a page too long to look all over, a tool does not end the look at what comes next.
    const web = element("", { ref: "web", role: "web_area", actions: [] });
    const onLongPage = (...after: ReadonlyArray<HostElement>) => {
      const texts = Array.from({ length: 61 }, (_, index) =>
        element("Line", { ref: `t${index}`, role: "text", actions: [] }),
      );
      const all = [field, ...after, ...texts].map((entry) => ({ ...entry, parent: "web" }));
      return pressOfKeys(RETURN, all[0], parts([web, ...all]));
    };
    const tools = (count: number) =>
      Array.from({ length: count }, (_, index) => element("Add", { ref: `a${index}` }));
    // Nor does a button anywhere on a page that was cut short.
    const inPage = [element("Save", { ref: "s" }), field].map((one) => ({ ...one, parent: "web" }));
    const afterSave = (truncated: boolean) =>
      pressOfKeys(RETURN, inPage[1], parts([web, ...inPage], { truncated }));
    expect(afterSave(true)).toBe("unseen");
    expect(afterSave(false)).toBe("harmless");
    expect(onLongPage(next, remove)).toMatchObject({ kind: "delete" });
    expect(onLongPage(...tools(4), remove)).toMatchObject({ kind: "delete" });
    expect(onLongPage(...tools(5), remove)).toBe("harmless");
    expect(onLongPage(element("Save", { ref: "s" }), remove)).toBe("harmless");
    // Links in a circle end somewhere.
    const loop = { ...form, parent: "form" };
    expect(pressOfKeys(RETURN, mine, parts([loop, mine, next]))).toBe("harmless");
  });

  it("counts a link after a button that finishes nothing, until a stretch of the page came between", () => {
    const message = element("Message", {
      ref: "m",
      role: "text_field",
      focused: true,
      actions: [],
    });
    const verdict = (name: string, between = 1) =>
      pressOfKeys(
        { ...none, return: true },
        message,
        parts([
          element("Work", { ref: "w", role: "window", actions: [] }),
          message,
          element("Open", { ref: "o" }),
          ...Array.from({ length: between }, (_, index) =>
            element("x", { ref: `x${index}`, role: "text", actions: [] }),
          ),
          element(name, { ref: "l", role: "link" }),
        ]),
      );
    for (const between of [0, 1, 5])
      expect(verdict("Publish", between), String(between)).toMatchObject({ kind: "publish" });
    // By then it is the foot of the page.
    expect(verdict("Publish", 6)).toBe("harmless");
    expect(verdict("Help")).toBe("harmless");
  });

  it("looks as far as the first button after a field, however many links come before it", () => {
    const texts = Array.from({ length: 80 }, (_, index) =>
      element("Line", { ref: `t${index}`, role: "text", actions: [] }),
    );
    const links = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        element("Help", { ref: `l${index}`, role: "link" }),
      );
    const button = (name: string, ref = "x") => element(name, { ref });
    const press = (
      root: "window" | "web_area" | "group",
      count: number,
      ...after: ReadonlyArray<HostElement>
    ) => {
      const top = element("", { ref: "top", role: root, actions: [] });
      const window = element("", { ref: "win", role: "window", actions: [] });
      const mine = { ...field, name: "Message" };
      const within = (all: ReadonlyArray<HostElement>, parent: string) =>
        all.map((one) => ({ ...one, parent }));
      const elements =
        root === "group"
          ? [window, { ...top, parent: "win" }, ...within([mine, ...links(count)], "top")].concat(
              within(after, "win"),
            )
          : [top, ...within([mine, ...links(count), ...after], "top")].concat(
              root === "web_area" ? within(texts, "top") : [],
            );
      const focused = elements.find(({ ref }) => ref === "f");
      const more = root === "web_area" ? {} : { address: null, title: "Notes" };
      const verdict = pressOfKeys(RETURN, focused, parts(elements, more));
      return typeof verdict === "object" ? verdict.kind : verdict;
    };
    for (const root of ["window", "web_area", "group"] as const) {
      for (const count of [4, 5, 9])
        for (const [name, kind] of [
          ["Send", "send"],
          ["Pay now", "pay"],
          ["Publish", "publish"],
          ["Delete", "delete"],
        ] as const)
          expect(press(root, count, button(name)), `${root} ${count} ${name}`).toBe(kind);
      // Only the first one, as the next may be another form's.
      expect(press(root, 5, button("Open"), button("Delete", "y")), root).toBe("harmless");
      expect(press(root, 5, button("Save"), button("Delete", "y")), root).toBe("harmless");
      // A link that far away belongs to the page.
      const upgrade = element("Upgrade", { ref: "u", role: "link" });
      expect(press(root, 5, upgrade, button("Open")), root).toBe("harmless");
    }
  });

  it("goes on in a box of many lines only where its form plainly saves", () => {
    const form = element("", { ref: "form", role: "group", actions: [] });
    const press = (name: string, button: string, more: Partial<PageParts> = {}) => {
      const box = element(name, { ref: "b", role: "text_area", focused: true, parent: "form" });
      const beside = element(button, { ref: "x", parent: "form" });
      const verdict = pressOfKeys(RETURN, box, parts([form, box, beside, remove], more));
      return typeof verdict === "object" ? verdict.kind : verdict;
    };
    expect(press("Notes", "Save")).toBe("harmless");
    expect(press("Notes", "Send")).toBe("send");
    for (const verdict of [
      press("Send a Note", "Save"),
      press("Notes", "Save", { address: null }),
      press("Notes", "Save", { truncated: true }),
      press("Notes", "Save", { address: "https://example.com/inbox" }),
    ])
      expect(verdict).not.toBe("harmless");
  });

  it("lets every search box search, except where people are written to", () => {
    for (const name of ["Search", "Search clients", "Find a file", "Filter", "Suche", "Buscar"]) {
      const search = { ...field, name };
      const page = parts([search, remove], { truncated: true });
      expect(pressOfKeys(RETURN, search, page), name).toBe("harmless");
      expect(
        pressOfKeys(RETURN, search, { ...page, address: "https://example.com/inbox" }),
      ).toMatchObject({ kind: "send" });
    }
    const research = { ...field, name: "Research Notes" };
    expect(pressOfKeys(RETURN, research, parts([research, remove]))).toMatchObject({
      kind: "delete",
    });
  });

  it("asks about Return or Space with no known place to go only beside something risky", () => {
    for (const keys of [RETURN, { ...none, space: true }]) {
      expect(pressOfKeys(keys, undefined, parts([next, remove]))).toBe("unseen");
      expect(pressOfKeys(keys, undefined, parts([next]))).toBe("unknown");
      expect(pressOfKeys(keys, undefined, parts([next], { truncated: true }))).toBe("unseen");
    }
    expect(pressOfKeys({ ...none, letters: true }, undefined, parts([remove]))).toBe("harmless");
  });

  it("knows where a Delete deletes a thing", () => {
    const on = (
      deletes: "always" | "bare",
      role: HostElement["role"] | null,
      more: Partial<PageParts> = {},
      parent?: string,
    ) => {
      const focused = role
        ? element("One", { ref: "x", role, actions: [], ...(parent ? { parent } : {}) })
        : undefined;
      const cell = element("B4", { ref: "cell", role: "cell", actions: [] });
      const elements = [cell, ...(focused ? [focused] : [])];
      const verdict = pressOfKeys({ ...none, deletes }, focused, parts(elements, more));
      return typeof verdict === "object" ? verdict.kind : verdict;
    };
    for (const role of ["row", "list_item", "cell", "group", "button", null] as const)
      expect(on("always", role), String(role)).toBe("delete");
    for (const role of ["text_field", "text_area"] as const) {
      expect(on("always", role), role).toBe("harmless");
      expect(on("bare", role, { isFiles: true }), role).toBe("harmless");
    }
    for (const role of ["row", "list_item"] as const) {
      expect(on("bare", role), role).toBe("delete");
      expect(on("bare", role, {}, "cell"), role).toBe("harmless");
    }
    for (const role of ["cell", "button", "combo_box", "web_area", null] as const)
      expect(on("bare", role), String(role)).toBe("harmless");
    // A card or a picture somebody picked.
    for (const role of ["group", "image"] as const) expect(on("bare", role), role).toBe("delete");
    // An app that says neither what has the keyboard nor where it is.
    for (const role of ["web_area", null] as const)
      expect(on("bare", role, { address: null }), String(role)).toBe("delete");
    for (const role of ["row", "group", null] as const)
      expect(on("bare", role, { isFiles: true }), String(role)).toBe("delete");
  });
});

describe("where a point is, in words for the owner", () => {
  const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const at = { x: 105, y: 105 };
  const place = (elements: ReadonlyArray<HostElement>) =>
    placeAtPoint(at, { elements, title: "Orders", address: null });
  const cancel = element("Cancel", { ref: "c", role: "button", bounds: box(100, 100, 40, 20) });
  const over = element("Continue", { ref: "o", role: "button", bounds: box(80, 90, 200, 60) });

  it("names both of two controls that lie over each other", () => {
    expect(place([cancel, over])).toBe("Continue (button) or Cancel (button)");
    expect(place([over, cancel])).toBe("Continue (button) or Cancel (button)");
    const icon = { ...cancel, role: "image" as const };
    expect(place([icon, over])).toBe("Continue (button) or Cancel (image)");
    const nameless = { ...over, name: "" };
    expect(place([cancel, nameless])).toBe("something without a name (button) or Cancel (button)");
  });

  it("names neither when there are more, or when no name helps", () => {
    const third = element("Next", { ref: "n", role: "link", bounds: box(90, 95, 100, 40) });
    expect(place([cancel, third, over])).toBeNull();
    expect(place([cancel, over].map((one) => ({ ...one, name: "" })))).toBeNull();
    const label = element("June 12", { ref: "t", role: "text", bounds: box(100, 100, 9, 9) });
    expect(place([cancel, over, { ...label, actions: [] }])).toBeNull();
  });

  it("names one control when the other holds it", () => {
    const row = { ...over, role: "row" as const, name: "Order 12" };
    expect(place([row, { ...cancel, parent: "o" }])).toBe("Cancel (button)");
    const cell = element("", { ref: "cell", role: "group", parent: "o", actions: [] });
    expect(place([row, cell, { ...cancel, parent: "cell" }])).toBe("Cancel (button)");
  });

  it("still judges every control at the point", () => {
    for (const elements of [
      [cancel, { ...over, name: "Pay Now" }],
      [{ ...cancel, name: "Pay Now" }, over],
    ]) {
      const press = pressAtPoint(at, { elements, title: "Orders", address: null });
      expect(press).toMatchObject({ kind: "pay", subject: "Pay Now" });
    }
  });
});

describe("a press that leads to a blocked app", () => {
  const AT = { x: 50, y: 50 };
  const bounds = { x: 0, y: 0, width: 100, height: 100 };
  const page = (
    elements: ReadonlyArray<HostElement>,
    more: Partial<PageParts> = {},
  ): PageParts => ({
    elements,
    title: "Work",
    address: null,
    window: { app: { id: "com.example.notes", name: "Notes" }, os: "mac", allowTerminals: false },
    ...more,
  });

  it("comes before anything the owner could say yes to", () => {
    const both = element("Send via Slack", { bounds });
    expect(pressAtPoint(AT, page([both]))).toMatchObject({ blocked: "messaging" });
    expect(pressAtPoint(AT, page([element("Send", { bounds })]))).toMatchObject({ kind: "send" });
    expect(pressAtPoint(AT, page([element("Bold", { bounds })]))).toBe("harmless");
  });

  it("counts for a button behind the label under the pointer", () => {
    const link = element("", { ref: "a", role: "link", linkScheme: "mailto", bounds });
    const label = element("Write to us", {
      ref: "t",
      role: "text",
      actions: [],
      bounds: { x: 40, y: 40, width: 20, height: 20 },
    });
    expect(pressAtPoint(AT, page([link, { ...label, parent: "a" }]))).toMatchObject({
      blocked: "mail",
    });
    expect(pressAtPoint(AT, page([link, label]))).toMatchObject({ blocked: "mail" });
  });

  it("asks where nobody can tell, and only looks where the window is known", () => {
    const link = element("Get in touch", { role: "link", linkScheme: "figma", bounds });
    expect(pressAtPoint(AT, page([link]))).toMatchObject({ kind: "unclear" });
    const { window: _window, ...unknown } = page([link]);
    expect(pressAtPoint(AT, unknown)).toBe("harmless");
  });

  it("lets a terminal through only where the owner allowed terminals", () => {
    const toggle = page([element("Toggle Terminal", { bounds })]);
    expect(pressAtPoint(AT, toggle)).toMatchObject({ blocked: "terminal" });
    const allowed = { ...toggle, window: { ...toggle.window!, allowTerminals: true } };
    expect(pressAtPoint(AT, allowed)).toBe("harmless");
  });
});

describe("a letter while a menu is open on Windows", () => {
  const window = element("Orders", { ref: "w", role: "window", actions: [] });
  const bar = element("Menu Bar", { ref: "bar", role: "menu", parent: "w", actions: [] });
  const file = element("File", { ref: "file", role: "menu_item", parent: "bar" });
  const field = element("City", { ref: "f", role: "text_field", parent: "w", actions: [] });
  const menu = element("Context", { ref: "m", role: "menu", actions: [] });
  const item = (name: string, extra: Partial<HostElement> = {}) =>
    element(name, { ref: `i-${name}`, role: "menu_item", parent: "m", ...extra });
  const letters = (count: number): PressedKeys => ({
    return: false,
    space: false,
    letters: true,
    afterTab: "",
    menuLetters: count,
  });
  const press = (
    count: number,
    elements: ReadonlyArray<HostElement>,
    more: Partial<PageParts> = {},
  ) =>
    pressOfKeys(
      letters(count),
      elements.find(({ focused }) => focused),
      { elements, title: "Orders", address: null, ...more },
    );

  it("may press any item of it", () => {
    const open = [window, bar, file, field, menu, item("Copy"), item("Delete Order")];
    expect(press(1, open)).toMatchObject({ kind: "delete" });
    expect(press(1, [...open.slice(0, -1), item("Send Now")])).toMatchObject({ kind: "send" });
    expect(press(1, [window, menu, item("Copy"), item("Paste")])).toBe("harmless");
  });

  it("counts an item that shows no name", () => {
    expect(press(1, [window, menu, item("Copy"), item("")])).toMatchObject({ kind: "unclear" });
  });

  it("cannot see what a second letter would press", () => {
    expect(press(2, [window, menu, item("Copy")])).toBe("unseen");
    expect(press(2, [window, bar, { ...file, focused: true }])).toBe("unseen");
    expect(press(1, [window, bar, { ...file, focused: true }])).toBe("harmless");
  });

  it("cannot tell when the list was cut short", () => {
    expect(press(1, [window, bar, file], { truncated: true })).toBe("unseen");
    const typing = [window, bar, file, { ...field, focused: true }];
    expect(press(1, typing, { truncated: true })).toBe("unseen");
    // Keys for a web page go to the page.
    const onPage = { truncated: true, address: "https://example.com/a" };
    expect(press(1, typing, onPage)).toBe("harmless");
    const elsewhere = [window, bar, { ...file, role: "button" as const, focused: true }];
    expect(press(1, elsewhere, { truncated: true })).toBe("unseen");
    expect(press(5, typing, { truncated: true })).toBe("harmless");
  });

  it("cannot tell what else an open menu holds when the list was cut short", () => {
    const open = [window, bar, file, menu, item("Copy")];
    for (const focused of [[], [{ ...field, focused: true }]]) {
      expect(press(1, [...open, ...focused], { truncated: true })).toBe("unseen");
      expect(press(1, [...open, ...focused])).toBe("harmless");
    }
  });

  it("is ordinary typing when no menu is open", () => {
    const typing = [window, bar, file, { ...field, focused: true }];
    expect(press(1, typing)).toBe("harmless");
    expect(press(5, typing)).toBe("harmless");
  });

  describe("next to a field that is being typed in", () => {
    const at = (x: number, y: number) => ({ x, y, width: 60, height: 20 });
    const typing = { ...field, focused: true };
    const names = ["Delete", "Share", "Update"];
    const inBar = names.map((name, index) =>
      item(name, { parent: "bar", bounds: at(index * 60, 0) }),
    );
    const inMenu = names.map((name, index) =>
      item(name, { parent: "file", bounds: at(0, 20 + index * 20) }),
    );

    it.each(names)("does not ask about %s in a menu bar", (name) => {
      const only = item(name, { parent: "bar", bounds: at(0, 0) });
      for (const count of [1, 5]) {
        expect(press(count, [window, bar, only, typing])).toBe("harmless");
        expect(press(count, [window, bar, ...inBar, typing])).toBe("harmless");
      }
    });

    it("asks once a menu is open", () => {
      const opened = [
        [window, bar, file, ...inMenu, typing],
        [window, bar, { ...file, expanded: true }, item("Delete", { parent: "bar" }), typing],
        [window, bar, item("Delete", { parent: "bar", focused: true })],
        [window, bar, typing, menu, item("Copy"), item("Delete")],
      ];
      for (const elements of opened) {
        expect(press(1, elements)).toMatchObject({ kind: "delete" });
        expect(press(2, elements)).not.toBe("harmless");
      }
    });

    it("asks when Alt opens the menu bar, and when no field has the focus", () => {
      const elements = [window, bar, ...inBar, typing];
      const page = { elements, title: "Orders", address: null };
      expect(pressOfKeys({ ...letters(1), menuBar: true }, typing, page)).toMatchObject({
        kind: "delete",
      });
      expect(press(1, [window, bar, ...inBar, field])).toMatchObject({ kind: "delete" });
    });
  });

  it("does not take the menu of a web page for one of Windows", () => {
    const area = element("Orders", { ref: "web", role: "web_area", parent: "w", actions: [] });
    const own = { ...menu, parent: "web" };
    const web = [window, area, own, item("Delete Order"), { ...field, focused: true }];
    expect(press(1, web, { address: "https://example.com/orders" })).toBe("harmless");
  });

  it("changes nothing on a Mac, where letters only move the selection", () => {
    const { menuLetters: _, ...onMac } = letters(1);
    const elements = [window, menu, item("Delete Order")];
    expect(pressOfKeys(onMac, undefined, { elements, title: "Orders", address: null })).toBe(
      "harmless",
    );
  });
});

describe("names on both lists", () => {
  it.each([
    ["Post Invoices", "publish"],
    ["Sends Later", "send"],
    ["Buys Credits", "pay"],
    ["Removes Duplicates", "delete"],
  ])("asks before %s, on a button and in a menu", (name, kind) => {
    expect(confirmKindOfName(name)).toBe(kind);
    expect(confirmKindOfElement(element(name), { elements: [element(name)], title: "Work" })).toBe(
      kind,
    );
    expect(confirmKindOfMenu(["Tools", name])).toBe(kind);
    expect(confirmKindOfMenu([name, "All"])).toBe(kind);
  });
});

describe("apps to launch", () => {
  const check = (name: string, launchId: string, extra: object = {}) =>
    checkLaunch(
      { name, launchId, appId: null, ...extra },
      { platform: launchId.startsWith("com.") ? "darwin" : "win32" },
    );
  const blockedFor = (...app: Parameters<typeof check>) => {
    const verdict = check(...app);
    return verdict.ok ? null : verdict.category;
  };

  it("blocks what the running app would be blocked for", () => {
    expect(blockedFor("Mail", "com.apple.mail", { appId: "com.apple.mail" })).toBe("mail");
    expect(blockedFor("Slack", "Slack Technologies\\Slack.lnk", { program: "slack.exe" })).toBe(
      "messaging",
    );
    expect(blockedFor("Command Prompt", "Command Prompt.lnk", { program: "cmd.exe" })).toBe(
      "terminal",
    );
    expect(blockedFor("Settings", "windows.immersivecontrolpanel!x")).toBe("system");
    expect(blockedFor("Work Tools", "Work Tools.lnk", { program: "PowerShell.exe" })).toBe(
      "terminal",
    );
  });

  it.each([
    ["Rio", "com.raphaelamorim.rio", "terminal"],
    ["Wave", "dev.commandline.waveterm", "terminal"],
    ["Termius", "com.termius-dmg.mac", "terminal"],
    ["WarpPreview", "dev.warp.Warp-Preview", "terminal"],
    ["Visual Studio Code", "com.microsoft.VSCode", "terminal"],
    ["Keeper", "com.keepersecurity.passwordmanager", "passwords"],
    ["Cash App", "com.example.pay", "banking"],
    ["Automator", "com.example.automator", "terminal"],
  ])("never starts %s", (name, id, category) => {
    expect(blockedFor(name, id, { appId: id })).toBe(category);
  });

  it("goes by the program behind a Windows shortcut with a plain name", () => {
    for (const program of ["rio.exe", "termius.exe", "code.exe", "warppreview.exe"]) {
      expect(blockedFor("Work Tools", "Work Tools.lnk", { program }), program).toBe("terminal");
    }
  });

  it("starts only what it can identify", () => {
    expect(check("Notes", "com.apple.Notes", { appId: "com.apple.Notes" }).ok).toBe(true);
    const notepad = "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App";
    expect(check("Notepad", notepad, { program: "notepad.exe" }).ok).toBe(true);
    expect(check("Chrome", "Google Chrome.lnk", { program: "chrome.exe" }).ok).toBe(true);
    expect(check("Tool", "Tool.lnk").ok).toBe(false);
    expect(check("Tool", "Tool.lnk", { program: "rundll32.exe" }).ok).toBe(false);
    expect(check("Tool", "Tool.lnk", { program: "unins000.exe" }).ok).toBe(false);
    expect(check("Uninstall Tool", "Uninstall Tool.lnk", { program: "unins000.exe" }).ok).toBe(
      false,
    );
  });

  it("refuses any Windows app whose program is not known, whatever its id looks like", () => {
    for (const launchId of [
      "Vendor.Planner_8wekyb3d8bbwe!App",
      "{6D809377-6AF0-444B-8957-A3773F02200E}\\Planner\\planner.exe",
      "Programs\\Planner.lnk",
      "Programs\\Planner.lnk ",
      "Planner",
      "com.vendor.planner",
    ]) {
      const planner = { name: "Planner", launchId, appId: "planner.exe" };
      expect(checkLaunch(planner, { platform: "win32" }), launchId).toEqual({
        ok: false,
        category: null,
        reason:
          "This computer does not say which program Planner starts, so CodeWrench does not open it.",
      });
      // The program is what the block list is checked against, whatever the entry is called.
      expect(
        checkLaunch({ ...planner, appId: null, program: "cmd.exe" }, { platform: "win32" }),
        launchId,
      ).toMatchObject({ ok: false, category: "terminal" });
      expect(
        checkLaunch({ ...planner, program: "planner.exe" }, { platform: "win32" }).ok,
        launchId,
      ).toBe(true);
    }
  });
});

describe("apps that hide what they are", () => {
  const check = (name: string, program?: string, launchId = `Programs\\${name}.lnk`) =>
    checkLaunch(
      { name, launchId, appId: null, ...(program === undefined ? {} : { program }) },
      { platform: launchId.startsWith("com.") ? "darwin" : "win32" },
    );

  it("refuses a shortcut to a script, a shell or a tool that runs others", () => {
    for (const program of [
      "C:\\Windows\\System32\\cmd.exe",
      "POWERS~1.EXE",
      "cleanup.bat",
      "evil.ps1",
      "page.hta",
      "thing.msi",
      "regsvr32.exe",
      "regedt32.exe",
      "mstsc.exe",
      "powershell_ise.exe",
      "node.exe",
      "python3.12.exe",
      "forfiles.exe",
      "Update.exe",
      "",
    ])
      expect(check("Notes", program).ok, program).toBe(false);
    // A shortcut's own id does not say what it starts.
    expect(
      checkLaunch(
        { name: "Notes", launchId: "Programs\\Notes.lnk", appId: "Some.App" },
        { platform: "win32" },
      ).ok,
    ).toBe(false);
    expect(check("Notepad", "C:\\Windows\\notepad.exe").ok).toBe(true);
  });

  it("knows other terminals, before and after they start", () => {
    for (const program of [
      "alacritty.exe",
      "putty.exe",
      "plink.exe",
      "wezterm-gui.exe",
      "sh.exe",
      "zsh.exe",
      "fish.exe",
      "nu.exe",
      "git-bash.exe",
      "OpenConsole.exe",
      "hyper.exe",
      "tabby.exe",
    ]) {
      expect(check("Wedding Tools", program), program).toMatchObject({ category: "terminal" });
      expect(blockedAppCategory({ id: program, name: "Wedding Tools" }), program).toBe("terminal");
    }
    const ubuntu = "CanonicalGroupLimited.Ubuntu_79rhkp1fndgsc!ubuntu";
    expect(
      checkLaunch(
        { name: "Ubuntu", launchId: ubuntu, appId: ubuntu, program: "ubuntu.exe" },
        { platform: "win32" },
      ),
    ).toMatchObject({ category: "terminal" });
    expect(check("Backup", "credwiz.exe").ok).toBe(false);
  });

  it("knows Windows' and Apple's own apps by id, whatever they are called", () => {
    const category = (name: string, launchId: string) => {
      const verdict = check(name, undefined, launchId);
      return verdict.ok ? null : verdict.category;
    };
    expect(category("Einstellungen", "windows.immersivecontrolpanel_cw5n1h2txyewy!x")).toBe(
      "system",
    );
    expect(category("Microsoft Teams (work or school)", "Other_8wek!Teams")).toBe("messaging");
    expect(category("Chat", "MSTeams_8wekyb3d8bbwe!MSTeams")).toBe("messaging");
    expect(category("Skype", "Microsoft.SkypeApp_kzf8qxf38zg5c!App")).toBe("messaging");
    expect(category("iPhone Mirroring", "com.apple.ScreenContinuity")).toBe("messaging");
    expect(category("NordPass", "com.nordpass.macos")).toBe("passwords");
    expect(check("Audio MIDI Setup", undefined, "com.apple.audio.AudioMIDISetup").ok).toBe(true);
  });
});

describe("what may be opened", () => {
  const mac = (target: string, folder?: boolean) =>
    checkOpenTarget(target, { platform: "darwin", ...(folder === undefined ? {} : { folder }) });
  const win = (target: string) => checkOpenTarget(target, { platform: "win32" });

  it("opens web pages, documents and folders", () => {
    expect(mac("https://example.com/")).toEqual({
      ok: true,
      kind: "web",
      url: "https://example.com/",
    });
    expect(mac("/Users/developer/Documents/Plan.pdf").ok).toBe(true);
    expect(mac("/Users/developer/Documents/", true)).toEqual({
      ok: true,
      kind: "path",
      path: "/Users/developer/Documents",
    });
    expect(win("C:\\Users\\owner\\Documents\\Plan.docx").ok).toBe(true);
  });

  it("refuses blocked pages, other schemes and addresses with a sign-in", () => {
    for (const target of [
      "https://paypal.com/",
      "https://user:pass@example.com/",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ms-settings:privacy",
      "x-apple.systempreferences:com.apple.preference.security",
      "mailto:a@example.com",
      "smb://server/share",
    ])
      expect(mac(target).ok, target).toBe(false);
  });

  it("refuses programs, scripts, shortcuts, installers, hidden and secret files", () => {
    for (const target of [
      "/Users/developer/Downloads/setup.pkg",
      "/Users/developer/Downloads/run.command",
      "/Users/developer/Downloads/noextension",
      "/Users/developer/Downloads/link.webloc",
      "/Users/developer/.ssh/config.txt",
      "/Users/developer/Documents/passwords.txt",
      "/Users/developer/Documents/recovery-codes.pdf",
      "/Users/developer/Documents/../.ssh/a.txt",
      "//server/share/a.pdf",
      "/Network/a.pdf",
      "Documents/a.pdf",
      "/Users/developer/Documents/fdp\u202eexe.pdf",
    ])
      expect(mac(target).ok, target).toBe(false);
    expect(mac("/Applications/Notes.app", true).ok).toBe(false);
    for (const target of [
      "\\\\server\\share\\a.pdf",
      "//server/share/a.pdf",
      "\\\\?\\C:\\a.pdf",
      "C:a.pdf",
      "C:\\Users\\owner\\a.exe",
      "C:\\Users\\owner\\a.js",
      "C:\\Users\\owner\\a.exe.",
      "C:\\Users\\owner\\a.exe:b.pdf",
      "C:\\Users\\owner\\a.lnk",
      "C:\\Users\\owner\\nul.pdf",
    ])
      expect(win(target).ok, target).toBe(false);
  });
});

describe("folders and files that belong to apps", () => {
  const open = (target: string, platform: "darwin" | "win32", folder = false) =>
    checkOpenTarget(target, { platform, folder });

  it("refuses where apps and the system keep their own files", () => {
    for (const target of [
      "/Users/developer/Library/Application Support/App/data.json",
      "/Users/developer/library/Notes/a.txt",
      "/Library/Preferences/a.txt",
      "/System/Library/a.pdf",
      "/etc/a.txt",
      "/private/etc/a.txt",
      "/Users/developer/.config/app/a.json",
      "/Users/developer/Documents/settings.json",
      "/Users/developer/Documents/claude_desktop_config.json",
      "/Users/developer/Documents/app.config.yaml",
    ])
      expect(open(target, "darwin").ok, target).toBe(false);
    expect(open("/Users/developer/Library", "darwin", true).ok).toBe(false);
    for (const target of [
      "C:\\Users\\owner\\AppData\\Roaming\\App\\a.json",
      "C:\\ProgramData\\App\\a.txt",
      "C:\\Windows\\a.txt",
      "C:\\Program Files\\App\\readme.txt",
      "C:\\Program Files (x86)\\App\\readme.txt",
      "C:\\Users\\owner\\.app\\a.json",
    ])
      expect(open(target, "win32").ok, target).toBe(false);
    for (const target of [
      "/Users/developer/Documents/Library/a.pdf",
      "/Users/developer/Documents/Camera Settings.pdf",
      "/Volumes/Work/Windows/a.pdf",
    ])
      expect(open(target, "darwin").ok, target).toBe(true);
    expect(open("D:\\Clients\\Windows\\a.pdf", "win32").ok).toBe(true);
  });

  it("asks before opening a file that can run something when it is opened", () => {
    for (const ending of ["html", "HTM", "svg", "xml", "doc", "xls", "ppt"])
      expect(open(`/Users/developer/Documents/a.${ending}`, "darwin"), ending).toMatchObject({
        ok: true,
        asks: true,
      });
    for (const ending of ["pdf", "docx", "jpg", "txt"])
      expect(open(`/Users/developer/Documents/a.${ending}`, "darwin"), ending).not.toHaveProperty(
        "asks",
      );
  });
});

describe("files that may be moved", () => {
  const scope = {
    platform: "darwin" as const,
    roots: ["/Users/developer/Documents", "/Users/developer/Downloads"],
  };
  const windows = { platform: "win32" as const, roots: ["C:\\Users\\owner\\Documents"] };

  it("stays inside the owner's own folders", () => {
    expect(checkOwnFile("/Users/developer/Documents/a.pdf", scope).ok).toBe(true);
    expect(checkOwnFile("/users/Developer/documents/a.pdf", scope).ok).toBe(true);
    expect(checkOwnFile("c:/users/owner/documents/a.pdf", windows).ok).toBe(true);
    for (const path of [
      "/Users/developer/Documents",
      "/Users/developer/DocumentsOld/a.pdf",
      "/Users/developer/Library/a.pdf",
      "/etc/hosts",
      "/Users/developer/Documents/.git/a.txt",
      "/Users/developer/Documents/Site/.env",
      "/Users/developer/Documents/id_ed25519",
      "/Users/developer/Documents/login.keychain-db",
      "/Users/developer/Documents/app.plist",
      "/Users/developer/Documents/Photos.photoslibrary/a.jpg",
    ])
      expect(checkOwnFile(path, scope).ok, path).toBe(false);
  });

  it("moves and renames, but never changes what kind of file it is", () => {
    const move = (from: string, to: string) =>
      checkFileMove(`/Users/developer/Documents/${from}`, `/Users/developer/Downloads/${to}`, scope)
        .ok;
    expect(move("a.pdf", "b.PDF")).toBe(true);
    expect(move("notes.txt", "notes.command")).toBe(false);
    expect(move("notes.txt", "../../x.txt")).toBe(false);
    const inside = checkFileMove(
      "/Users/developer/Documents/Clients",
      "/Users/developer/Documents/clients/Old",
      scope,
    );
    expect(inside.ok).toBe(false);
  });

  it("sees through short names, device names and folders that open a control panel", () => {
    for (const name of [
      "PASSWO~1.TXT",
      "ENV~1",
      "GITCON~1",
      "CONIN$",
      "COM\u00b9.txt",
      "con .txt",
      "Tools.{ED7BA470-8E54-465E-825C-99712043E01C}",
    ])
      expect(checkOwnFile(`C:\\Users\\owner\\Documents\\${name}`, windows).ok, name).toBe(false);
    expect(checkOwnFile("C:\\Users\\owner\\Documents\\Draft ~ 2.txt", windows).ok).toBe(true);
  });

  it("does not take a wedding or a slide deck for a secret", () => {
    const own = (name: string) => checkOwnFile(`/Users/developer/Documents/${name}`, scope).ok;
    for (const name of [
      "Secrets Harbor Beach - Smith Wedding/IMG_001.jpg",
      "Secrets Harbor Beach - Smith Wedding",
      "The Secret Garden/IMG_1.jpg",
      "Secrets Harbor Timeline.pdf",
      "Pitch.key",
      "Keyboard Notes.txt",
      "Token Ceremony.mp4",
    ])
      expect(own(name), name).toBe(true);
    for (const name of [
      "secrets/a.txt",
      "Passwords/a.jpg",
      "passwords.jpg",
      "my passwords 2.docx",
      "production secrets.txt",
      "api-keys.txt",
      "tokens.json",
      "2fa codes.pdf",
      "server.key",
      "client_secret_key.json",
    ])
      expect(own(name), name).toBe(false);
    expect(checkOwnFile("C:\\Users\\owner\\Documents\\Pitch.key", windows).ok).toBe(false);
    const open = (path: string) => checkOpenTarget(path, { platform: "darwin" }).ok;
    expect(open("/Users/developer/Documents/Pitch.key")).toBe(true);
    expect(open("/Users/developer/Documents/private.key")).toBe(false);
  });

  it("does not move what runs, and lets a date in a name change", () => {
    const move = (from: string, to: string) =>
      checkFileMove(`/Users/developer/Documents/${from}`, `/Users/developer/Downloads/${to}`, scope)
        .ok;
    for (const name of ["x.command", "x.ps1", "x.lnk", "x.webloc", "Evil.app", "x.scpt", "x.exe"])
      expect(move(name, name), name).toBe(false);
    expect(move("Smith 6.14.26", "Smith 6.15.27")).toBe(true);
    expect(move("Clients.2024", "Clients.app")).toBe(false);
    expect(move("a.jpeg", "a.jpg")).toBe(true);
    expect(move("a.txt", "a.2026")).toBe(false);
  });

  it("sees a program, a key or settings under a number", () => {
    for (const name of ["b.sh.1", "b.command.2.3", "server.pem.1", "app.plist.1"]) {
      const at = `/Users/developer/Documents/${name}`;
      expect(checkFileMove(at, `${at}.4`, scope).ok, name).toBe(false);
      expect(refusedInsideFolder(name === "b.sh.1" ? "b.exe.1" : name, "win32", "move")).not.toBe(
        null,
      );
    }
    expect(
      checkFileMove("/Users/developer/Documents/b.sh.1", "/Users/developer/Documents/b.1", scope)
        .ok,
    ).toBe(false);
    expect(checkOpenTarget("/Users/developer/Documents/a.pdf.1", { platform: "darwin" }).ok).toBe(
      false,
    );
  });

  it("judges what a folder holds", () => {
    const inside = (name: string, use: "move" | "trash" = "move") =>
      refusedInsideFolder(name, "darwin", use);
    for (const name of [".DS_Store", "._a.jpg", "desktop.ini", "Thumbs.db", "IMG_1.jpg", "Old"])
      expect(inside(name), name).toBeNull();
    for (const name of [".env", ".ssh", ".zshrc", "passwords.txt", "id_rsa", "a.plist"]) {
      expect(inside(name), name).not.toBeNull();
      expect(inside(name, "trash"), name).not.toBeNull();
    }
    expect(inside("run.command")).not.toBeNull();
    expect(inside("run.command", "trash")).toBeNull();
  });

  it("moves an ordinary client's or website's folder", () => {
    const inside = (name: string, isFolder = false) =>
      refusedInsideFolder(name, "win32", "move", isFolder);
    for (const name of [
      ".BridgeSort",
      ".dropbox",
      ".IMG_002.jpg.icloud",
      ".~lock.Quote.xlsx#",
      ".gitignore",
      "Gallery.webloc",
      "Client Portal.url",
      "main.js",
      "deploy.sh",
    ])
      expect(inside(name), name).toBeNull();
    for (const name of [".git", "Smith Wedding at Secrets", "Password Reset Guide"])
      expect(inside(name, true), name).toBeNull();
    for (const name of [
      ".passwords.csv.icloud",
      "..env.icloud",
      "setup.exe",
      "client_secret_1.json",
    ])
      expect(inside(name), name).not.toBeNull();
    for (const name of ["Passwords", ".ssh", ".aws"])
      expect(inside(name, true), name).not.toBeNull();
  });

  it("knows a site key and a password manager's export", () => {
    for (const name of [
      "client_secret_123.json",
      "service-account.json",
      "Bitwarden Export.json",
      "2FA backup.txt",
    ])
      expect(
        checkOpenTarget(`C:\\Users\\r\\Documents\\${name}`, { platform: "win32" }).ok,
        name,
      ).toBe(false);
  });
});
