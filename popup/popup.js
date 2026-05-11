const state = {
  candidates: [],
  selectedId: null,
  activeTabId: null,
  autoRefreshEnabled: true,
  selectedColumns: null,
  dedupeEnabled: false,
  autoStopEnabled: true
};

const els = {
  scanBtn: document.getElementById("scanBtn"),
  pickBtn: document.getElementById("pickBtn"),
  previewBtn: document.getElementById("previewBtn"),
  exportBtn: document.getElementById("exportBtn"),
  exportPagedBtn: document.getElementById("exportPagedBtn"),
  pickNextBtn: document.getElementById("pickNextBtn"),
  pickPageBtn: document.getElementById("pickPageBtn"),
  select: document.getElementById("candidateSelect"),
  autoRefreshToggle: document.getElementById("autoRefreshToggle"),
  pageModeSelect: document.getElementById("pageModeSelect"),
  nextSelectorInput: document.getElementById("nextSelectorInput"),
  pageSelectorInput: document.getElementById("pageSelectorInput"),
  startPageInput: document.getElementById("startPageInput"),
  maxPagesInput: document.getElementById("maxPagesInput"),
  waitMsInput: document.getElementById("waitMsInput"),
  dedupeToggle: document.getElementById("dedupeToggle"),
  autoStopToggle: document.getElementById("autoStopToggle"),
  status: document.getElementById("status"),
  previewWrap: document.getElementById("previewWrap"),
  previewMeta: document.getElementById("previewMeta"),
  previewColumns: document.getElementById("previewColumns"),
  columnSelectWrap: document.getElementById("columnSelectWrap"),
  columnCheckboxes: document.getElementById("columnCheckboxes"),
  previewTableWrap: document.getElementById("previewTableWrap"),
  strategyBadge: document.getElementById("strategyBadge")
};

async function getActiveTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number") {
    throw new Error("No active tab found.");
  }
  return tab.id;
}

function setStatus(message, isError = false) {
  els.status.textContent = message;
  els.status.classList.toggle("error", isError);
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function sendToTab(message) {
  const tabId = await getActiveTabId();

  const shouldReinject = (response) => {
    if (!response || response.ok !== false) {
      return false;
    }
    const text = String(response.error || "").toLowerCase();
    return text.includes("unsupported request type") || text.includes("invalid request");
  };

  try {
    const response = await chrome.tabs.sendMessage(tabId, message);
    if (shouldReinject(response)) {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["scripts/content.js"]
      });
      return chrome.tabs.sendMessage(tabId, message);
    }
    return response;
  } catch (_) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["scripts/content.js"]
    });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function sendToTabWithRetry(message, attempts = 18, delayMs = 350) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await sendToTab(message);
      if (response && response.ok === false) {
        const errorText = String(response.error || "").toLowerCase();
        const retryable = errorText.includes("unsupported request type")
          || errorText.includes("invalid request")
          || errorText.includes("receiving end does not exist")
          || errorText.includes("could not establish connection");
        if (!retryable) {
          return response;
        }
      } else {
        return response;
      }
      lastError = new Error(response?.error || "Message retry needed.");
    } catch (error) {
      lastError = error;
    }
    await sleep(delayMs);
  }
  throw lastError || new Error("Timed out waiting for the page to be ready.");
}

function escapeCsvCell(value) {
  const raw = String(value || "");
  const protectedValue = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(protectedValue)) {
    return `"${protectedValue.replace(/"/g, '""')}"`;
  }
  return protectedValue;
}

function buildCsv(headers, rows) {
  const allRows = [];
  if (Array.isArray(headers) && headers.length > 0) {
    allRows.push(headers);
  }
  allRows.push(...rows);
  return allRows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
}

function renderCandidates(candidates) {
  const prevSelection = state.selectedId;
  state.candidates = candidates;
  els.select.innerHTML = "";

  for (const candidate of candidates) {
    const option = document.createElement("option");
    option.value = candidate.id;
    const mode = candidate.type === "native" ? "native" : candidate.strategy || "div";
    let text = `${candidate.label} (${candidate.rows} x ${candidate.cols}) [${mode}]`;
    if (Array.isArray(candidate.headers) && candidate.headers.length > 0) {
      const colNames = candidate.headers.join(", ");
      text += `\n  Columns: ${colNames}`;
    }
    option.textContent = text;
    els.select.appendChild(option);
  }

  if (candidates.length > 0) {
    const preferred = candidates.find((c) => c.id === prevSelection);
    state.selectedId = preferred ? preferred.id : candidates[0].id;
    els.select.value = state.selectedId;
    setStatus(`Found ${candidates.length} candidate blocks.`);
  } else {
    state.selectedId = null;
    els.strategyBadge.textContent = "";
    setStatus("No table-like data blocks found.", true);
  }
}

function selectedCandidateId() {
  const id = els.select.value;
  state.selectedId = id || null;
  return state.selectedId;
}

function renderPreview(preview) {
  const { headers, rows, truncated, totalRows, strategy, candidateType } = preview;
  els.previewWrap.hidden = false;
  els.previewMeta.textContent = `Showing ${rows.length} of ${totalRows} rows${truncated ? " (truncated)" : ""}.`;
  els.strategyBadge.textContent = `${candidateType} | ${strategy || "unknown"}`;

  if (headers.length > 0) {
    els.previewColumns.textContent = `Columns (${headers.length}): ${headers.join(" • ")}`;
    state.selectedColumns = headers.reduce((acc, col) => {
      acc[col] = true;
      return acc;
    }, {});
    renderColumnCheckboxes(headers);
  } else {
    els.previewColumns.textContent = "";
    els.columnSelectWrap.hidden = true;
  }

  const table = document.createElement("table");
  table.className = "preview-table";

  if (headers.length > 0) {
    const thead = document.createElement("thead");
    const tr = document.createElement("tr");
    for (const h of headers) {
      const th = document.createElement("th");
      th.textContent = h;
      tr.appendChild(th);
    }
    thead.appendChild(tr);
    table.appendChild(thead);
  }

  const tbody = document.createElement("tbody");
  for (const row of rows) {
    const tr = document.createElement("tr");
    for (const cell of row) {
      const td = document.createElement("td");
      td.textContent = cell;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  els.previewTableWrap.innerHTML = "";
  els.previewTableWrap.appendChild(table);
}

function renderColumnCheckboxes(headers) {
  els.columnSelectWrap.hidden = false;
  els.columnCheckboxes.innerHTML = "";
  for (const header of headers) {
    const label = document.createElement("label");
    label.className = "column-checkbox";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = true;
    input.addEventListener("change", (e) => {
      state.selectedColumns[header] = e.target.checked;
    });
    label.appendChild(input);
    const span = document.createElement("span");
    span.textContent = header;
    label.appendChild(span);
    els.columnCheckboxes.appendChild(label);
  }
}

function triggerCsvDownload(csvText, filename) {
  const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function scanPage() {
  setStatus("Scanning page...");
  els.previewWrap.hidden = true;

  const response = await sendToTab({ type: "scanCandidates" });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Scan failed.");
  }

  renderCandidates(response.candidates);

  if (els.autoRefreshToggle.checked) {
    await sendToTab({ type: "startDynamicWatch" });
  }
}

function applyDynamicCandidates(candidates) {
  if (!Array.isArray(candidates)) {
    return;
  }
  renderCandidates(candidates);
  setStatus("Detected data changed. Candidate list updated.");
}

async function pickOnPage() {
  setStatus("Click a highlighted table on the page. Press Esc to cancel.");
  const response = await sendToTab({ type: "startPickMode" });

  if (!response || !response.ok) {
    throw new Error(response?.error || "Pick mode failed.");
  }

  if (!response.selectedId) {
    setStatus("Selection canceled.");
    return;
  }

  const selected = state.candidates.find((c) => c.id === response.selectedId);
  if (!selected) {
    await scanPage();
  }

  els.select.value = response.selectedId;
  state.selectedId = response.selectedId;
  setStatus("Selection captured from page.");
}

async function previewSelection() {
  const candidateId = selectedCandidateId();
  if (!candidateId) {
    throw new Error("Select a data block first.");
  }

  setStatus("Building preview...");
  const response = await sendToTab({ type: "previewCandidate", candidateId, maxRows: 20 });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Preview failed.");
  }

  renderPreview(response.preview);
  setStatus("Preview ready.");
}

async function exportSelection() {
  const candidateId = selectedCandidateId();
  if (!candidateId) {
    throw new Error("Select a data block first.");
  }

  setStatus("Generating CSV...");
  const response = await sendToTab({ type: "exportCandidateCsv", candidateId });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Export failed.");
  }

  if (typeof response.csv === "string") {
    triggerCsvDownload(response.csv, response.filename);
  }
  setStatus(`Downloaded ${response.filename}.`);
}

async function exportPagedSelection() {
  const candidateId = selectedCandidateId();
  if (!candidateId) {
    throw new Error("Select a data block first.");
  }

  const maxPages = Math.max(1, Number(els.maxPagesInput.value || 5));
  const waitMs = Math.max(200, Number(els.waitMsInput.value || 1200));
  const pageMode = (els.pageModeSelect.value || "next").trim();
  const nextSelector = (els.nextSelectorInput.value || "").trim();
  const pageSelector = (els.pageSelectorInput.value || "").trim();
  const startPage = Math.max(1, Number(els.startPageInput.value || 1));
  const selectedCandidate = state.candidates.find((candidate) => candidate.id === candidateId);
  if (!selectedCandidate) {
    throw new Error("Selected data block is no longer available. Scan the page again.");
  }

  const dedupeEnabled = els.dedupeToggle.checked;
  const autoStopEnabled = els.autoStopToggle.checked;
  const selectedColumnNames = state.selectedColumns ? Object.keys(state.selectedColumns).filter((col) => state.selectedColumns[col]) : [];

  const candidateTemplate = {
    type: selectedCandidate.type,
    strategy: selectedCandidate.strategy || "",
    selector: selectedCandidate.selector || "",
    cols: selectedCandidate.cols || 0
  };

  const headers = [];
  const allRows = [];
  let pagesCollected = 0;
  let nextPageNumber = pageMode === "page-number" ? startPage + 1 : null;

  setStatus("Collecting data across pages...");
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    setStatus(`Collecting page ${pageIndex + 1} of up to ${maxPages}...`);
    const collectResponse = await sendToTabWithRetry({
      type: "collectCandidatePage",
      candidateTemplate
    });

    if (!collectResponse || !collectResponse.ok) {
      throw new Error(collectResponse?.error || "Paged export failed.");
    }

    if (headers.length === 0 && Array.isArray(collectResponse.headers) && collectResponse.headers.length > 0) {
      headers.push(...collectResponse.headers);
    }
    if (Array.isArray(collectResponse.rows) && collectResponse.rows.length > 0) {
      allRows.push(...collectResponse.rows);
    }
    pagesCollected += 1;

    if (pageIndex === maxPages - 1) {
      break;
    }

    const advanceResponse = await sendToTabWithRetry({
      type: "advancePagination",
      pageMode,
      nextSelector,
      pageSelector,
      targetPageNumber: nextPageNumber,
      autoStop: autoStopEnabled
    });

    if (!advanceResponse || !advanceResponse.ok) {
      throw new Error(advanceResponse?.error || "Paged export failed.");
    }

    if (!advanceResponse.moved) {
      setStatus(`Pagination ended after ${pagesCollected} page(s).`);
      break;
    }

    if (pageMode === "page-number") {
      nextPageNumber += 1;
    }

    await sleep(waitMs);
  }

  if (pagesCollected === 0) {
    throw new Error("No pages collected for export.");
  }

  const filteredHeaders = selectedColumnNames.length > 0 ? selectedColumnNames : headers;
  const headerIndexes = filteredHeaders.length > 0 ? headers.map((h) => filteredHeaders.includes(h) ? headers.indexOf(h) : -1).filter((i) => i >= 0) : Array.from({length: headers.length}, (_, i) => i);
  
  const filteredRows = allRows.map((row) => headerIndexes.map((idx) => row[idx] || ""));
  
  let deduped = filteredRows;
  if (dedupeEnabled) {
    const seen = new Set();
    deduped = filteredRows.filter((row) => {
      const key = row.join("\x00");
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  const csv = buildCsv(filteredHeaders, deduped);
  const downloadResponse = await sendToTabWithRetry({
    type: "downloadCsv",
    csv,
    paged: true
  });

  if (!downloadResponse || !downloadResponse.ok) {
    triggerCsvDownload(csv, "paged-export.csv");
    setStatus(`Downloaded paged-export.csv from ${pagesCollected} page(s) (${deduped.length} rows).`);
    return;
  }

  setStatus(`Downloaded ${downloadResponse.filename} from ${pagesCollected} page(s) (${deduped.length} rows${dedupeEnabled ? " after dedup" : ""}).`);
}

async function pickNextButtonOnPage() {
  setStatus("Click the Next pagination button on page. Press Esc to cancel.");
  const response = await sendToTab({ type: "startPickNextMode" });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Could not pick next button.");
  }

  if (!response.selector) {
    setStatus("Next button selection canceled.");
    return;
  }

  els.nextSelectorInput.value = response.selector;
  setStatus("Next button selector captured.");
}

async function pickPageNumberOnPage() {
  setStatus("Click a numbered page item on page. Press Esc to cancel.");
  const response = await sendToTab({ type: "startPickPageMode" });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Could not pick page item.");
  }

  if (!response.selector) {
    setStatus("Page number selection canceled.");
    return;
  }

  els.pageSelectorInput.value = response.selector;
  if (typeof response.pageNumber === "number" && Number.isFinite(response.pageNumber)) {
    els.startPageInput.value = String(response.pageNumber);
  }
  setStatus("Page selector captured.");
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "candidatesUpdated") {
    return;
  }

  if (!state.autoRefreshEnabled) {
    return;
  }

  if (typeof state.activeTabId === "number" && sender?.tab?.id !== state.activeTabId) {
    return;
  }

  applyDynamicCandidates(message.candidates);
});

els.scanBtn.addEventListener("click", () => {
  scanPage().catch((err) => setStatus(err.message, true));
});

els.pickBtn.addEventListener("click", () => {
  pickOnPage().catch((err) => setStatus(err.message, true));
});

els.previewBtn.addEventListener("click", () => {
  previewSelection().catch((err) => setStatus(err.message, true));
});

els.exportBtn.addEventListener("click", () => {
  exportSelection().catch((err) => setStatus(err.message, true));
});

els.exportPagedBtn.addEventListener("click", () => {
  exportPagedSelection().catch((err) => setStatus(err.message, true));
});

els.pickNextBtn.addEventListener("click", () => {
  pickNextButtonOnPage().catch((err) => setStatus(err.message, true));
});

els.pickPageBtn.addEventListener("click", () => {
  pickPageNumberOnPage().catch((err) => setStatus(err.message, true));
});

els.autoRefreshToggle.addEventListener("change", () => {
  state.autoRefreshEnabled = els.autoRefreshToggle.checked;
  sendToTab({ type: state.autoRefreshEnabled ? "startDynamicWatch" : "stopDynamicWatch" })
    .catch(() => {
      setStatus("Could not toggle dynamic watch on this page.", true);
    });
});

els.select.addEventListener("change", () => {
  state.selectedId = els.select.value || null;
});

scanPage().catch((err) => setStatus(err.message, true));

getActiveTabId()
  .then((tabId) => {
    state.activeTabId = tabId;
  })
  .catch(() => {
    state.activeTabId = null;
  });
