/*
 * Architecture:
 *   popup.js (UI) --STARTJOB/READPAGE--> background.js (this file,
 *   the service worker) --drives the page via playwright-crx-->
 *   Ancestry's tab, and --RESET/ADDIMAGE/FINALIZE--> offscreen.js.
 *
 *   The offscreen document exists because MV3 service workers have
 *   no DOM, so they can't build a PDF (pdf-lib) or create Blob URLs
 *   themselves. chrome.offscreen gives us a DOM-capable context to
 *   do that work in.
 *
 *   `mode` controls what a job actually produces:
 *     "separate" - download each image as a JPG only, no PDF.
 *     "combine"  - produce only the combined PDF.
 *     "both"     - the original behavior: JPGs and the PDF.
 *
 *   Every mode discovers an image's URL the same way: by clicking
 *   Ancestry's own Save UI and observing the resulting native
 *   Chrome download (there is no simpler API to fetch the image
 *   directly). That's why "combine" still triggers a real per-image
 *   download - it then deletes the JPG once it's embedded in the
 *   PDF, since there's no way to get the URL without it.
 */
import {
  crx,
  expect
} from "playwright-crx/test";

/*
 * Only one Playwright session/offscreen document can usefully run
 * at a time, so this simple flag is enough to reject a second
 * START_JOB while one is already in flight.
 */
let jobRunning = false;

/*
 * Aborted by STOP_JOB while a job is running. The main loop checks
 * it between pages, and every wait inside a page (for the download
 * to start or finish) also listens to it, so STOP takes effect right
 * away instead of after a wait that could last minutes.
 */
let jobAbort = null;

/*
 * playwright-crx allows only one session at a time: a second
 * crx.start() throws "crxApplication is already started". This
 * chains READ_PAGE calls so two quick ones (e.g. the popup opened
 * twice) run one after another instead of colliding.
 */
let readPageQueue = Promise.resolve();

chrome.runtime.onMessage.addListener(
  (message, sender, sendResponse) => {

    if (message?.target !== "background") {
      return;
    }

    if (message.type === "READ_PAGE") {

      /*
       * While a job runs it owns the Playwright session, so don't
       * start another one (that used to throw and leave the popup
       * showing an error). The popup shows the job's progress instead.
       */
      if (jobRunning) {
        sendResponse({
          ok: false,
          busy: true,
          error: "A download job is running."
        });

        return;
      }

      const read =
        readPageQueue.then(() =>
          readPageNumber(message.tabId)
        );

      // Keep the queue going even if this read fails.
      readPageQueue =
        read.catch(() => {});

      read
        .then(({ pageNumber, totalPages }) => {
          sendResponse({
            ok: true,
            pageNumber,
            totalPages
          });
        })
        .catch(error => {
          sendResponse({
            ok: false,
            error: error.message
          });
        });

      // Keep the message channel open for the async sendResponse above.
      return true;
    }

    if (message.type === "START_JOB") {

      if (jobRunning) {
        sendResponse({
          ok: false,
          error: "A download job is already running."
        });

        return;
      }

      jobRunning = true;
      jobAbort = new AbortController();

      /*
       * Acknowledge immediately that the job started - the popup
       * doesn't wait on this message for progress/completion. It
       * instead polls chrome.storage.local (see setStatus) and the
       * badge text, since the job can run far longer than a single
       * message round-trip should be held open for.
       */
      sendResponse({
        ok: true
      });

      runDownloadJob({
        tabId: message.tabId,
        endPage: Number(message.endPage),
        caseName: message.caseName,
        mode: message.mode,
        signal: jobAbort.signal
      })
        .catch(async error => {

          console.error(
            "Ancestry download failed:",
            error
          );

          await setStatus({
            state: "error",
            message: error.message
          });

          await chrome.action.setBadgeText({
            text: "!"
          });

        })
        .finally(() => {
          jobRunning = false;
          jobAbort = null;
        });

      return;
    }

    if (message.type === "STOP_JOB") {

      if (!jobRunning) {
        sendResponse({
          ok: false,
          error: "No download job is running."
        });

        return;
      }

      jobAbort?.abort();

      sendResponse({
        ok: true
      });

      return;
    }
  }
);

async function readPageNumber(tabId) {

  const crxApp =
    await crx.start();

  let page;

  try {

    page =
      await crxApp.attach(tabId);

    const pageNumberInput =
      page.getByRole(
        "textbox",
        { name: "Page number" }
      );

    const pageNumber =
      await pageNumberInput.inputValue({
        timeout: 10000
      });

    return {
      pageNumber,
      totalPages: await readTotalPages(page)
    };

  } finally {

    /*
     * Unconditional cleanup: if inputValue() above threw (e.g. the
     * page navigated away), we still want to detach/close rather
     * than leak this Playwright session.
     */
    if (page) {
      try {
        await crxApp.detach(page);
      } catch {
        // Ignore detach failure.
      }
    }

    await crxApp.close();
  }
}

/*
 * The file's total image count, from the "298 of 578" box next to
 * Ancestry's page-number input (the 578 is span.imageCountText).
 * Returns null instead of throwing if it can't be read, so a change
 * to Ancestry's markup only removes the cap rather than breaking
 * the extension.
 */
async function readTotalPages(page) {

  try {

    const text =
      await page
        .locator(".imageCountText")
        .first()
        .textContent({
          timeout: 5000
        });

    // Strip separators such as the comma in "1,204".
    const total =
      Number(
        String(text).replace(/[^\d]/g, "")
      );

    if (Number.isInteger(total) && total > 0) {
      return total;
    }

  } catch (error) {
    console.warn(
      "Could not read the file's total image count:",
      error
    );
  }

  return null;
}

async function runDownloadJob({
  tabId,
  endPage,
  caseName,
  mode,
  signal
}) {

  // See the mode summary at the top of this file: only "separate"
  // skips the offscreen document and the PDF entirely.
  const buildsPdf = mode !== "separate";

  const safeCaseName =
    sanitizeFilename(caseName);

  await setStatus({
    state: "starting"
  });

  await chrome.action.setBadgeText({
    text: "..."
  });

  if (buildsPdf) {

    await ensureOffscreenDocument();

    const resetResponse =
      await sendToOffscreen({
        type: "RESET"
      });

    if (!resetResponse?.ok) {
      throw new Error(
        resetResponse?.error ||
        "Could not initialize PDF builder."
      );
    }
  }

  const crxApp =
    await crx.start({
      slowMo: 100
    });

  let page;

  try {

    page =
      await crxApp.attach(tabId);

    /*
     * The viewer's site, e.g. "ancestry.com". Only downloads from
     * this site are taken as page images (see
     * waitForNextChromeDownload).
     */
    const siteHost =
      new URL(page.url()).hostname
        .replace(/^www\./, "");

    const saveButton =
      page.getByRole(
        "button",
        { name: "Save" }
      );

    const downloadButton =
      page.getByRole(
        "button",
        { name: "Save to your computer" }
      );

    const nextButton =
      page.getByRole(
        "button",
        { name: "Next image" }
      ).first();

    const pageNumberInput =
      page.getByRole(
        "textbox",
        { name: "Page number" }
      );

    const startText =
      await pageNumberInput.inputValue();

    const startPage =
      Number(startText);

    if (!Number.isInteger(startPage)) {
      throw new Error(
        `Could not read starting image number: ${startText}`
      );
    }

    if (!Number.isInteger(endPage)) {
      throw new Error(
        "The ending image number is invalid."
      );
    }

    if (endPage < startPage) {
      throw new Error(
        `Ending image ${endPage} is before ` +
        `starting image ${startPage}.`
      );
    }

    /*
     * The popup already caps the last image # at the file's total,
     * but it can be out of date (e.g. the user switched to another
     * file without reopening it), so check again here.
     */
    const totalPages =
      await readTotalPages(page);

    if (
      totalPages !== null &&
      endPage > totalPages
    ) {
      throw new Error(
        `Last image ${endPage} is past the end of ` +
        `this file (${totalPages} images).`
      );
    }

    let stoppedEarly = false;
    let embeddedCount = 0;
    let lastImageNumber = null;

    /*
     * The loop runs inside its own try so that if a page fails
     * partway through a long job, the pages already embedded can
     * still be saved as a partial PDF (see the catch below) before
     * the finally block closes the offscreen document holding them.
     */
    try {
      for (
        let imageNumber = startPage;
        imageNumber <= endPage;
        imageNumber++
      ) {

        if (signal.aborted) {
          stoppedEarly = true;
          break;
        }

        const currentValue =
          Number(
            await pageNumberInput.inputValue()
          );

        if (currentValue !== imageNumber) {
          throw new Error(
            `Expected image ${imageNumber}, ` +
            `but Ancestry shows ${currentValue}.`
          );
        }

        await setStatus({
          state: "running",
          start: startPage,
          end: endPage,
          current: imageNumber,
          caseName: safeCaseName
        });

        await chrome.action.setBadgeText({
          text: String(imageNumber)
        });

        console.log(
          `Downloading image ${imageNumber}...`
        );
          /*
           * Start listening BEFORE clicking the download
           * button so we cannot miss Chrome's download event.
           */
          const chromeDownloadPromise =
            waitForNextChromeDownload(30000, {
              siteHost,
              signal
            });

          // Awaited below; this only stops a STOP that lands while
          // the clicks are still running from showing up as an
          // unhandled rejection.
          chromeDownloadPromise.catch(() => {});

          await saveButton.click();

          await expect(
            downloadButton
          ).toBeVisible({
            timeout: 5000
          });

          await downloadButton.click();

          /*
           * We deliberately use Chrome's native download
           * event rather than Playwright's "download" event.
           */
          const chromeDownload =
            await chromeDownloadPromise;

          if (!chromeDownload) {
            throw new Error(
              `Chrome did not detect a download ` +
              `for image ${imageNumber}.`
            );
          }

          console.log(
            `Chrome started download ${chromeDownload.id}`,
            chromeDownload.url
          );

          /*
           * Wait until the file has completely downloaded.
           */
          await waitForChromeDownloadComplete(
            chromeDownload.id,
            120000,
            signal
          );

          /*
           * Re-query Chrome now that the download is done.
           * This gives us the final URL after redirects.
           *
           * This is the only way this code has to learn the image's
           * fetchable URL - Ancestry doesn't expose it any other way
           * we could find (e.g. as a plain <img src>). That's why
           * even "combine" mode, which doesn't want to keep the JPG,
           * still has to go through a real download to discover it.
           */
          const finishedDownloads =
            await chrome.downloads.search({
              id: chromeDownload.id
            });

          const finishedDownload =
            finishedDownloads[0];

          if (!finishedDownload) {
            throw new Error(
              `Could not find completed download ` +
              `for image ${imageNumber}.`
            );
          }

          console.log(
            "Completed download:",
            finishedDownload
          );

          const imageUrl =
            finishedDownload.finalUrl ||
            finishedDownload.url;

          if (!imageUrl) {
            throw new Error(
              `No image URL was available for ` +
              `image ${imageNumber}.`
            );
          }

          if (buildsPdf) {

            /*
             * The image has already been downloaded normally
             * by Ancestry. Now fetch the same image into our
             * offscreen document so it can be added to the PDF.
             */
            const addResponse =
              await sendToOffscreen({
                type: "ADD_IMAGE",
                pageNumber: imageNumber,
                filename:
                  finishedDownload.filename,
                url: imageUrl
              });

            if (!addResponse?.ok) {
              throw new Error(
                addResponse?.error ||
                `Could not add image ${imageNumber} ` +
                `to the PDF.`
              );
            }

            embeddedCount++;

            console.log(
              `Added image ${imageNumber} to PDF.`
            );
          }

        /*
         * "combine" mode only wants the final PDF, not the
         * individual JPGs Ancestry's Save button just wrote
         * to disk in order for us to discover the image URL.
         * Now that the image is embedded in the PDF, delete that
         * JPG from disk - there's no way to avoid the download
         * happening in the first place (see the comment above),
         * only to clean it up afterward.
         *
         * The entry deliberately stays in Chrome's download
         * history (not erased) so it's easy to check afterward
         * which images were actually downloaded/skipped if
         * something goes wrong.
         */
        if (mode === "combine") {

          try {
            await chrome.downloads.removeFile(
              chromeDownload.id
            );
          } catch (error) {
            console.warn(
              `Could not remove intermediate JPG for ` +
              `image ${imageNumber}:`,
              error
            );
          }
        }

        console.log(
          `Finished image ${imageNumber}.`
        );

        lastImageNumber = imageNumber;

        /*
         * Stop here on the final image.
         */
        if (imageNumber === endPage) {
          break;
        }

        /*
         * Move to the next image and verify the page number
         * changes before continuing.
         */
        const expectedNext =
          String(imageNumber + 1);

        await nextButton.click();

        await expect(
          pageNumberInput
        ).toHaveValue(
          expectedNext,
          {
            timeout: 20000
          }
        );
      }
    } catch (error) {

      // STOP pressed mid-page: same as a stop between pages.
      if (isStopError(error)) {
        stoppedEarly = true;
      } else {

        if (buildsPdf && embeddedCount > 0) {

          await setStatus({
            state: "running",
            start: startPage,
            end: endPage,
            current: lastImageNumber,
            message: "Saving partial PDF..."
          });

          try {
            const partialName =
              await savePdf({
                safeCaseName,
                startPage,
                lastPageInPdf: lastImageNumber,
                suffix: "_partial"
              });

            error.message =
              error.message.replace(/\.?$/, ".") +
              ` Images ${startPage}-${lastImageNumber} were ` +
              `saved as ${partialName}.`;
          } catch (pdfError) {
            console.warn(
              "Could not save the partial PDF:",
              pdfError
            );
          }
        }

        throw error;
      }
    }

    let pdfName;

    /*
     * If STOP was pressed before any page was embedded, there's no
     * partial PDF to build - skip straight to reporting "stopped".
     */
    if (buildsPdf && embeddedCount > 0) {

      /*
       * Build the final PDF. If stoppedEarly, this only contains
       * the pages that were embedded before the stop request.
       */
      const lastPageInPdf =
        stoppedEarly ? lastImageNumber : endPage;

      await setStatus({
        state: "running",
        start: startPage,
        end: endPage,
        current: lastPageInPdf,
        message: "Building PDF..."
      });

      pdfName =
        await savePdf({
          safeCaseName,
          startPage,
          lastPageInPdf
        });
    }

    await setStatus({
      state: stoppedEarly ? "stopped" : "done",
      start: startPage,
      end: endPage,
      current: stoppedEarly ? lastImageNumber : endPage,
      pdfName,
      caseName: safeCaseName
    });

    await chrome.action.setBadgeText({
      text: stoppedEarly ? "STOP" : "OK"
    });

    console.log(
      stoppedEarly ?
        (pdfName ?
          `Stopped: ${pdfName}` :
          `Stopped at image ${lastImageNumber}`) :
        (pdfName ?
          `Done: ${pdfName}` :
          `Done: images ${startPage}-${endPage}`)
    );

  } finally {

    if (page) {
      try {
        await crxApp.detach(page);
      } catch (error) {
        console.warn(
          "Could not detach Playwright:",
          error
        );
      }
    }

    try {
      await crxApp.close();
    } catch {
      // Ignore.
    }

    /*
     * Closing the offscreen document releases its in-memory
     * pdfDoc. Always attempted, even in "separate" mode where
     * one was never opened - closeDocument() just throws (caught
     * below) if there's nothing to close.
     */
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // It may already be closed.
    }
  }
}

/*
 * Builds the PDF from every page embedded so far in the offscreen
 * document, saves it to disk, and returns its filename. Used both
 * for the normal finish/STOP and for a partial PDF after an error.
 */
async function savePdf({
  safeCaseName,
  startPage,
  lastPageInPdf,
  suffix = ""
}) {

  await chrome.action.setBadgeText({
    text: "PDF"
  });

  const finalResponse =
    await sendToOffscreen({
      type: "FINALIZE"
    });

  if (!finalResponse?.ok) {
    throw new Error(
      finalResponse?.error ||
      "Could not create the PDF."
    );
  }

  const pdfName =
    `${safeCaseName}_${startPage}-${lastPageInPdf}${suffix}.pdf`;

  try {

    const pdfDownloadId =
      await chrome.downloads.download({
        url: finalResponse.blobUrl,
        filename: pdfName,
        saveAs: false,
        conflictAction: "overwrite"
      });

    await waitForChromeDownloadComplete(
      pdfDownloadId,
      180000
    );

  } finally {

    await sendToOffscreen({
      type: "REVOKE_URL",
      url: finalResponse.blobUrl
    });
  }

  return pdfName;
}

async function ensureOffscreenDocument() {

  const offscreenUrl =
    chrome.runtime.getURL(
      "offscreen.html"
    );

  // Chrome allows only one offscreen document per extension at a
  // time; calling createDocument() while one already exists throws.
  const contexts =
    await chrome.runtime.getContexts({
      contextTypes: [
        "OFFSCREEN_DOCUMENT"
      ],
      documentUrls: [
        offscreenUrl
      ]
    });

  if (contexts.length > 0) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: [
      "BLOBS"
    ],
    justification:
      "Build a PDF and create Blob URLs for downloaded case images."
  });
}

async function sendToOffscreen(message) {

  return await chrome.runtime.sendMessage({
    target: "offscreen",
    ...message
  });
}

/*
 * Resolves with the next download that came from the viewer's
 * site, or null on timeout. Any other download the user starts
 * meanwhile is ignored - it used to be taken as the page image,
 * and in "combine" mode it was then deleted from disk.
 */
function waitForNextChromeDownload(
  timeoutMs,
  { siteHost, signal } = {}
) {

  return new Promise((resolve, reject) => {

    let finished = false;

    const finish = (value, error) => {

      if (finished) {
        return;
      }

      finished = true;

      clearTimeout(timer);

      chrome.downloads.onCreated
        .removeListener(listener);

      signal?.removeEventListener(
        "abort",
        onAbort
      );

      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const listener = item => {

      if (
        siteHost &&
        !isFromSite(item, siteHost)
      ) {
        console.log(
          "Ignoring unrelated download:",
          item.id,
          item.url
        );
        return;
      }

      finish(item);
    };

    const onAbort = () =>
      finish(null, stopError());

    chrome.downloads.onCreated
      .addListener(listener);

    const timer =
      setTimeout(() => finish(null), timeoutMs);

    if (signal?.aborted) {
      onAbort();
      return;
    }

    signal?.addEventListener(
      "abort",
      onAbort
    );
  });
}

/*
 * siteHost is the viewer's hostname without a leading "www."
 * (e.g. "ancestry.com", "ancestry.co.uk"). A download counts as
 * the site's if its URL or its referrer is on that host or a
 * subdomain of it.
 */
function isFromSite(item, siteHost) {

  return [
    item.finalUrl,
    item.url,
    item.referrer
  ].some(value => {

    try {
      const host =
        new URL(value).hostname;

      return host === siteHost ||
        host.endsWith(`.${siteHost}`);
    } catch {
      return false;
    }
  });
}

/*
 * Resolves once Chrome reports the download complete.
 *
 * The listener is attached BEFORE the current state is checked.
 * The old version checked first and listened second, and Chrome
 * usually fires "complete" only 1-5 ms after the check returns
 * "in_progress" - so now and then the event landed in that gap,
 * was lost, and the job froze for the full timeout. The longer
 * the job, the more likely it hit that gap at least once, which
 * is why it showed up on 100+ image runs.
 *
 * A once-a-second poll backs up the event, so even a dropped
 * event costs about a second instead of the whole timeout.
 */
function waitForChromeDownloadComplete(
  downloadId,
  timeoutMs,
  signal
) {

  return new Promise((resolve, reject) => {

    let settled = false;

    const settle = (error) => {

      if (settled) {
        return;
      }

      settled = true;

      clearTimeout(timer);
      clearInterval(poller);

      chrome.downloads.onChanged
        .removeListener(listener);

      signal?.removeEventListener(
        "abort",
        onAbort
      );

      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    const handleState = (state, reason) => {

      if (state === "complete") {
        settle();
      } else if (state === "interrupted") {
        // Chrome's reason, e.g. FILE_NO_SPACE when the disk is full.
        settle(
          new Error(
            `Chrome download ${downloadId} was interrupted` +
            (reason ? ` (${reason}).` : ".")
          )
        );
      }
    };

    const listener = delta => {

      if (delta.id === downloadId) {
        handleState(
          delta.state?.current,
          delta.error?.current
        );
      }
    };

    const checkNow = () => {

      chrome.downloads.search({ id: downloadId })
        .then(items =>
          handleState(items[0]?.state, items[0]?.error)
        )
        .catch(() => {
          // A failed poll is retried on the next tick.
        });
    };

    const onAbort = () => settle(stopError());

    // Listen first, then check - see the comment above.
    chrome.downloads.onChanged
      .addListener(listener);

    const timer =
      setTimeout(() => {
        settle(
          new Error(
            `Timed out waiting for download ${downloadId}.`
          )
        );
      }, timeoutMs);

    const poller =
      setInterval(checkNow, 1000);

    if (signal?.aborted) {
      onAbort();
      return;
    }

    signal?.addEventListener(
      "abort",
      onAbort
    );

    checkNow();
  });
}

/*
 * Thrown by any wait that STOP interrupts, so the main loop can
 * tell "user pressed STOP" apart from a real failure.
 */
function stopError() {

  const error =
    new Error("Stopped by user.");

  error.name = "StopRequested";

  return error;
}

function isStopError(error) {
  return error?.name === "StopRequested";
}


function sanitizeFilename(value) {

  const cleaned =
    String(value || "Ancestry Case")
      .trim()
      // Strip characters illegal in filenames on Windows/macOS.
      .replace(
        /[<>:"/\\|?*\x00-\x1F]/g,
        "-"
      )
      .replace(/\.+$/g, "")
      .slice(0, 120);

  return cleaned || "Ancestry Case";
}

async function setStatus(status) {

  await chrome.storage.local.set({
    ancestryJob: status
  });
}

