/**
 * Saves a file through the browser's download flow. A signed asset URL is fetched
 * into a Blob first so cross-origin downloads stay inside the desktop client
 * instead of navigating its custom app scheme to an external browser.
 */
export async function saveAssetFile(input: {
  readonly name: string;
  readonly file?: Blob | null | undefined;
  readonly prepareUrl: () => Promise<string | null>;
}): Promise<void> {
  let file = input.file;
  if (!file) {
    const target = await input.prepareUrl();
    if (!target) throw new Error("Reconnect to the environment and try again.");
    const response = await fetch(target);
    if (!response.ok) throw new Error("The file could not be loaded. Try again.");
    file = await response.blob();
  }
  const downloadUrl = URL.createObjectURL(file);
  try {
    const anchor = document.createElement("a");
    anchor.href = downloadUrl;
    anchor.download = input.name;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
  }
}
