const currentEl = document.getElementById("current");
const caseNameEl = document.getElementById("caseName");
const endPageEl = document.getElementById("endPage");
const statusEl = document.getElementById("status");
const separate = document.getElementById("separate");
const separateNcombine = document.getElementById("separateNcombine");
const combine = document.getElementById("combine");
const stop = document.getElementById("stop");

let activeTabId = null;
let startPage = null;
// The open file's last image #, or null if it couldn't be read.
let totalPages = null;
let pageReady = false;
let jobActive = false;

function showError(message) {
  statusEl.className = "error";
  statusEl.textContent = `Error: ${message}`;
}

async function readCurrentPage() {
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true
    });

    if (!tab || !tab.id) {
      throw new Error("Could not identify the active tab. Try refreshing the tab.");
    }

    activeTabId = tab.id;

    const response = await chrome.runtime.sendMessage({
      target: "background",
      type: "READ_PAGE",
      tabId: activeTabId
    });

    /*
     * A job is running and owns the page. Not an error: leave the
     * start image as-is and let refreshStatus() show the job's
     * progress. Once the job ends, refreshStatus() calls this again.
     */
    if (response?.busy) {
      currentEl.textContent = "In use";
      pageReady = false;
      applyButtonState();

      /*
       * The job's status can already say "done" while the background
       * is still releasing the page, so try again shortly unless the
       * job is visibly still running.
       */
      if (!jobActive) {
        setTimeout(readCurrentPage, 1000);
      }
      return;
    }

    if (!response?.ok) {
      throw new Error(
        response?.error || "Could not read the Ancestry page. Try refreshing the tab."
      );
    }

    startPage = Number(response.pageNumber);

    if (!Number.isInteger(startPage)) {
      throw new Error("The current page number was not valid.");
    }

    totalPages = Number.isInteger(response.totalPages)
      ? response.totalPages
      : null;

    endPageEl.min = startPage;

    if (totalPages !== null) {
      currentEl.textContent = `${startPage} of ${totalPages}`;
      endPageEl.max = totalPages;
      endPageEl.placeholder = totalPages;
    } else {
      // Can't tell where the file ends: fall back to no upper cap.
      console.warn("Could not read the file's total image count; last image # is not capped.");
      currentEl.textContent = startPage;
      endPageEl.removeAttribute("max");
    }

    pageReady = true;
    applyButtonState();
    updateReadinessMessage();

  } catch (error) {
    currentEl.textContent = "Unavailable";
    pageReady = false;
    applyButtonState();
    updateReadinessMessage();
    showError(error.message);
  }
}

async function refreshStatus() {
  const { ancestryJob } =
    await chrome.storage.local.get("ancestryJob");

  if (!ancestryJob) {
    return;
  }

  const wasActive = jobActive;

  jobActive =
    ancestryJob.state === "running" ||
    ancestryJob.state === "starting";

  applyButtonState();

  /*
   * The job just ended while the popup was open: re-read the page so
   * the start image and buttons come back without reopening it.
   */
  if (wasActive && !jobActive) {
    readCurrentPage();
  }

  if (ancestryJob.state === "error") {
    showError(ancestryJob.message);
    return;
  }

  if (jobActive) {

    if (ancestryJob.current) {
      statusEl.className = "";
      statusEl.textContent =
        `Downloading image ${ancestryJob.current} ` +
        `of ${ancestryJob.end}...`;
    } else {
      statusEl.textContent = "Starting...";
    }

    return;
  }

  if (!isReady()) {
    updateReadinessMessage();
    return;
  }

  if (ancestryJob.state === "done") {
    statusEl.className = "success";
    statusEl.textContent = ancestryJob.pdfName
      ? `Finished. Created ${ancestryJob.pdfName}`
      : `Finished downloading images ${ancestryJob.start}-${ancestryJob.end}.`;
    return;
  }

  if (ancestryJob.state === "stopped") {
    statusEl.className = "";

    if (ancestryJob.current == null) {
      statusEl.textContent = "Stopped by user before any pages were downloaded.";
    } else if (ancestryJob.pdfName) {
      statusEl.textContent =
        `Stopped by user at page ${ancestryJob.current}. ` +
        `PDF saved with pages up to ${ancestryJob.current} (${ancestryJob.pdfName}).`;
    } else {
      statusEl.textContent = `Stopped by user at page ${ancestryJob.current}.`;
    }
  }
}

function isEndPageValid() {
  const raw = endPageEl.value.trim();

  if (raw === "") {
    return false;
  }

  const value = Number(raw);

  return Number.isInteger(value) &&
    value >= startPage &&
    !isPastLastImage(value);
}

// True when the value is beyond the open file's last image.
function isPastLastImage(value) {
  return totalPages !== null && value > totalPages;
}

function isReady() {
  return pageReady && isEndPageValid();
}

function setStartButtonsDisabled(disabled) {
  separate.disabled = disabled;
  combine.disabled = disabled;
  separateNcombine.disabled = disabled;
}

function applyButtonState() {
  if (jobActive) {
    setStartButtonsDisabled(true);
    stop.disabled = false;
    return;
  }

  stop.disabled = true;
  setStartButtonsDisabled(!isReady());
}

function updateReadinessMessage() {
  if (jobActive) {
    return;
  }

  statusEl.className = "";

  if (!pageReady) {
    statusEl.textContent =
      "Please open a file on Ancestry.com that you want to download.";
  } else if (isPastLastImage(Number(endPageEl.value.trim()))) {
    statusEl.textContent =
      `Last image # can't be more than ${totalPages} (the last image in this file).`;
  } else if (!isEndPageValid()) {
    statusEl.textContent = "Please enter a valid last image #.";
  } else {
    statusEl.textContent = "";
  }
}

async function startJob(mode) {
  try {
    const endPage = Number(endPageEl.value);
    const caseName =
      caseNameEl.value.trim() || "Ancestry Case";

    jobActive = true;
    applyButtonState();
    statusEl.className = "";
    statusEl.textContent = "Starting download...";

    const response = await chrome.runtime.sendMessage({
      target: "background",
      type: "START_JOB",
      tabId: activeTabId,
      endPage,
      caseName,
      mode
    });

    if (!response?.ok) {
      throw new Error(
        response?.error || "Could not communicate within extension components."
      );
    }

  } catch (error) {
    jobActive = false;
    applyButtonState();
    showError(error.message);
  }
}

async function stopJob() {
  stop.disabled = true;

  const response = await chrome.runtime.sendMessage({
    target: "background",
    type: "STOP_JOB"
  });

  if (response?.ok) {
    return;
  }

  const { ancestryJob } =
    await chrome.storage.local.get("ancestryJob");

  if (
    ancestryJob &&
    (ancestryJob.state === "running" || ancestryJob.state === "starting")
  ) {
    /*
     * Background says no job is running, but storage still says one is:
     * the background process died mid-job (e.g. the MV3 service worker
     * got suspended) without ever writing a terminal status. Reconcile
     * storage ourselves so the UI doesn't stay stuck showing stale
     * progress forever.
     */
    await chrome.storage.local.set({
      ancestryJob: {
        ...ancestryJob,
        state: "error",
        message:
          "The download stopped responding partway through (the browser likely " +
          "suspended the extension in the background). Any images already fully " +
          "downloaded and saved to disk should still be there, but no PDF was " +
          "produced for this run. You can start a new download."
      }
    });

    jobActive = false;
    applyButtonState();
    refreshStatus();
    return;
  }

  showError(
    response?.error || "Could not communicate within extension components."
  );
}

separate.addEventListener("click", () => startJob("separate"));
combine.addEventListener("click", () => startJob("combine"));
separateNcombine.addEventListener("click", () => startJob("both"));
stop.addEventListener("click", () => stopJob());
endPageEl.addEventListener("input", () => {
  applyButtonState();
  updateReadinessMessage();
});

applyButtonState();
updateReadinessMessage();

readCurrentPage();
refreshStatus();

setInterval(refreshStatus, 1000);
