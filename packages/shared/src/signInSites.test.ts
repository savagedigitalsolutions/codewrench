import { describe, expect, it } from "vite-plus/test";

import {
  GOOGLE_ACCOUNT_SITE,
  isBlockedSignInHost,
  isBlockedSignInSite,
  signInSiteForHost,
  signInSiteOf,
} from "./signInSites.ts";

describe("signInSiteOf", () => {
  it("groups hosts and domain cookies under their registrable domain", () => {
    expect(signInSiteOf("app.fathom.ai")).toBe("fathom.ai");
    expect(signInSiteOf(".fathom.ai")).toBe("fathom.ai");
    expect(signInSiteOf("accounts.google.com")).toBe("google.com");
    expect(signInSiteOf("shop.example.co.uk")).toBe("example.co.uk");
    expect(signInSiteOf("WWW.Example.COM.")).toBe("example.com");
  });

  it("is null for addresses that are not sites", () => {
    expect(signInSiteOf("localhost")).toBeNull();
    expect(signInSiteOf("127.0.0.1")).toBeNull();
    expect(signInSiteOf("co.uk")).toBeNull();
    expect(signInSiteOf("")).toBeNull();
  });
});

describe("blocked mail", () => {
  it("never brings Gmail or Inbox cookies", () => {
    for (const host of ["mail.google.com", ".mail.google.com", "inbox.google.com"]) {
      expect(isBlockedSignInHost(host), host).toBe(true);
      expect(signInSiteForHost(host, ["google.com"], true), host).toBeNull();
    }
    expect(isBlockedSignInSite("co.uk")).toBe(true);
    expect(isBlockedSignInSite("app.fathom.ai")).toBe(true);
    expect(isBlockedSignInSite("fathom.ai")).toBe(false);
  });

  it("treats Missive as an ordinary site", () => {
    for (const host of ["mail.missiveapp.com", ".missiveapp.com"]) {
      expect(isBlockedSignInHost(host), host).toBe(false);
      expect(signInSiteForHost(host, ["missiveapp.com"], false), host).toBe("missiveapp.com");
    }
    expect(isBlockedSignInSite("missiveapp.com")).toBe(false);
  });
});

describe("signInSiteForHost", () => {
  it("brings only the picked sites", () => {
    expect(signInSiteForHost("app.fathom.ai", ["fathom.ai"], false)).toBe("fathom.ai");
    expect(signInSiteForHost("example.com", ["fathom.ai"], false)).toBeNull();
    // A look-alike is not a subdomain.
    expect(signInSiteForHost("evilfathom.ai", ["fathom.ai"], false)).toBeNull();
  });

  it("brings the Google account only when it is ticked on its own", () => {
    expect(signInSiteForHost("accounts.google.com", ["google.com"], false)).toBeNull();
    expect(signInSiteForHost(".google.com", [], true)).toBe(GOOGLE_ACCOUNT_SITE);
    expect(signInSiteForHost("accounts.google.com", [], true)).toBe(GOOGLE_ACCOUNT_SITE);
    expect(signInSiteForHost("mail.google.com", [], true)).toBeNull();
  });
});
