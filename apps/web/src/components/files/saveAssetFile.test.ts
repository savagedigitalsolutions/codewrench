import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { saveAssetFile } from "./saveAssetFile";

describe("saveAssetFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubDownloadTarget() {
    const clicked: Array<{ href: string; download: string }> = [];
    const anchor = {
      href: "",
      download: "",
      click() {
        clicked.push({ href: this.href, download: this.download });
      },
    };
    vi.stubGlobal("document", { createElement: () => anchor });
    vi.stubGlobal("URL", {
      createObjectURL: (blob: Blob) => `blob:${blob.size}`,
      revokeObjectURL: () => undefined,
    });
    return clicked;
  }

  it("downloads the signed file under its own name", async () => {
    const clicked = stubDownloadTarget();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04])));
    vi.stubGlobal("fetch", fetchMock);

    await saveAssetFile({
      name: "Target-List.xlsx",
      prepareUrl: async () => "https://host/api/assets/token/Target-List.xlsx",
    });

    expect(fetchMock).toHaveBeenCalledWith("https://host/api/assets/token/Target-List.xlsx");
    expect(clicked).toEqual([{ href: "blob:4", download: "Target-List.xlsx" }]);
  });

  it("reports a refused or failed download instead of saving an error page", async () => {
    const clicked = stubDownloadTarget();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 404 })),
    );

    await expect(
      saveAssetFile({ name: "a.xlsx", prepareUrl: async () => "https://host/x" }),
    ).rejects.toThrow("The file could not be loaded. Try again.");
    await expect(saveAssetFile({ name: "a.xlsx", prepareUrl: async () => null })).rejects.toThrow(
      "Reconnect to the environment and try again.",
    );
    expect(clicked).toEqual([]);
  });
});
