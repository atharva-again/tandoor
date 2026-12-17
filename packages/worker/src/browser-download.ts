import type { Browser, Page } from "playwright-core";
import { BROWSER_DOWNLOAD_DIR, BROWSER_DOWNLOAD_ID, BROWSER_FILE_LIMIT } from "../../shared/src/browser-contract.js";

type Download = { id: string; filename: string };

/** CDP downloads live on the remote VM. Return a GUID, never a path supplied by the page. */
export async function browserDownload(browser: Browser, page: Page, trigger: () => Promise<unknown>, signal: AbortSignal): Promise<Download> {
  const tab = await page.context().newCDPSession(page);
  const frames = new Set<string>();
  const cdp = await browser.newBrowserCDPSession().catch(async (error: unknown) => {
    await tab.detach().catch(() => undefined);
    throw error;
  });
  let download: Download | undefined;
  try {
    const { frameTree } = await tab.send("Page.getFrameTree");
    const addFrames = (tree: typeof frameTree) => {
      frames.add(tree.frame.id);
      tree.childFrames?.forEach(addFrames);
    };
    addFrames(frameTree);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: BROWSER_DOWNLOAD_DIR, eventsEnabled: true });
    signal.throwIfAborted();

    const result = await new Promise<Download>((resolve, reject) => {
      const deadline = setTimeout(() => fail(new Error("The browser did not finish a download within 30 seconds.")), 30_000);
      const abort = () => fail(signal.reason);
      const cleanup = () => {
        clearTimeout(deadline);
        signal.removeEventListener("abort", abort);
      };
      const fail = (error?: unknown) => {
        cleanup();
        reject(error ?? new Error("The browser did not complete the download."));
      };
      signal.addEventListener("abort", abort, { once: true });
      cdp.on("Browser.downloadWillBegin", ({ frameId, guid, suggestedFilename }) => {
        if (!download && frames.has(frameId) && BROWSER_DOWNLOAD_ID.test(guid)) {
          download = { id: guid, filename: suggestedFilename };
        }
      });
      cdp.on("Browser.downloadProgress", ({ guid, receivedBytes, totalBytes, state }) => {
        if (guid !== download?.id) return;
        if (Math.max(receivedBytes, totalBytes) > BROWSER_FILE_LIMIT) {
          fail(new Error("Browser downloads are limited to 10 MiB."));
        } else if (state === "completed") {
          cleanup();
          resolve(download);
        } else if (state === "canceled") fail();
      });
      void trigger().catch((error: unknown) => {
        // Playwright can report a download navigation before CDP emits the download event.
        const startedDownload = error instanceof Error && (
          error.message.includes("net::ERR_ABORTED") ||
          /^page\.goto: Download is starting(?:\r?\n|$)/.test(error.message)
        );
        if (!download && !startedDownload) fail(error);
      });
    });
    download = undefined;
    return result;
  } finally {
    if (download) await cdp.send("Browser.cancelDownload", { guid: download.id }).catch(() => undefined);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: false }).catch(() => undefined);
    await Promise.allSettled([tab.detach(), cdp.detach()]);
  }
}
