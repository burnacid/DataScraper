const state = {
  candidates: [],
  selectedId: null,
  tabId: null,
  windowId: null,
  autoRefreshEnabled: true,
  // Column choices from the last preview: { candidateId, headers, keep: boolean[] }
  columnSelection: null,
  busy: false,
  scanned: false,
  sessionPort: null,
  sessionTabId: null
};

const $ = (id) => document.getElementById(id);

const els = {
  scanBtn: $("scanBtn"),
  pickBtn: $("pickBtn"),
  exportBtn: $("exportBtn"),
  exportPagedBtn: $("exportPagedBtn"),
  pickNextBtn: $("pickNextBtn"),
  pickPageBtn: $("pickPageBtn"),
  grantBtn: $("grantBtn"),
  candidateList: $("candidateList"),
  candidateCount: $("candidateCount"),
  loadingState: $("loadingState"),
  emptyState: $("emptyState"),
  autoRefreshToggle: $("autoRefreshToggle"),
  pagingDetails: $("pagingDetails"),
  nextSelectorInput: $("nextSelectorInput"),
  pageSelectorInput: $("pageSelectorInput"),
  startPageInput: $("startPageInput"),
  maxPagesInput: $("maxPagesInput"),
  waitMsInput: $("waitMsInput"),
  dedupeToggle: $("dedupeToggle"),
  autoStopToggle: $("autoStopToggle"),
  status: $("status"),
  statusText: $("statusText"),
  previewWrap: $("previewWrap"),
  previewMeta: $("previewMeta"),
  columnSelectWrap: $("columnSelectWrap"),
  columnCheckboxes: $("columnCheckboxes"),
  columnCount: $("columnCount"),
  toggleAllColsBtn: $("toggleAllColsBtn"),
  previewTableWrap: $("previewTableWrap"),
  strategyBadge: $("strategyBadge")
};

const ACTION_BUTTONS = [
  els.scanBtn, els.pickBtn, els.exportBtn,
  els.exportPagedBtn, els.pickNextBtn, els.pickPageBtn
];

const STRATEGY_LABELS = {
  native: "HTML table",
  "native-table": "HTML table",
  "aria-rows": "ARIA grid",
  repeated: "Repeated items"
};

// ---------- Preferences (per-browser convenience only) ----------

const PREFS_KEY = "dscrape-prefs";

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {};
  } catch (_) {
    return {};
  }
}

function savePrefs() {
  const prefs = {
    delimiter: radioValue("delimiter"),
    pageMode: radioValue("pageMode"),
    maxPages: els.maxPagesInput.value,
    maxWaitMs: els.waitMsInput.value,
    dedupe: els.dedupeToggle.checked,
    autoStop: els.autoStopToggle.checked,
    autoRefresh: els.autoRefreshToggle.checked,
    pagingOpen: els.pagingDetails.open
  };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {
  }
}

function applyPrefs() {
  const prefs = loadPrefs();
  setRadio("delimiter", prefs.delimiter || ",");
  setRadio("pageMode", prefs.pageMode || "next");
  if (prefs.maxPages) {
    els.maxPagesInput.value = prefs.maxPages;
  }
  if (prefs.maxWaitMs) {
    els.waitMsInput.value = prefs.maxWaitMs;
  }
  if (typeof prefs.dedupe === "boolean") {
    els.dedupeToggle.checked = prefs.dedupe;
  }
  if (typeof prefs.autoStop === "boolean") {
    els.autoStopToggle.checked = prefs.autoStop;
  }
  if (typeof prefs.autoRefresh === "boolean") {
    els.autoRefreshToggle.checked = prefs.autoRefresh;
  }
  state.autoRefreshEnabled = els.autoRefreshToggle.checked;
  els.pagingDetails.open = Boolean(prefs.pagingOpen);
  updatePageModeFields();
}

function radioValue(name) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value || "";
}

function setRadio(name, value) {
  const input = document.querySelector(`input[name="${name}"][value="${CSS.escape(value)}"]`)
    || document.querySelector(`input[name="${name}"]`);
  if (input) {
    input.checked = true;
  }
}

function updatePageModeFields() {
  const mode = radioValue("pageMode") || "next";
  for (const el of document.querySelectorAll("[data-mode]")) {
    el.hidden = el.dataset.mode !== mode;
  }
}

// ---------- Status / busy ----------

// kind: "info" | "busy" | "ok" | "error" (a boolean true still means error)
function setStatus(message, kind = "info") {
  const resolved = kind === true ? "error" : kind === false ? "info" : kind;
  els.status.hidden = !message;
  els.statusText.textContent = message || "";
  els.status.className = `status is-${resolved}`;
}

function updateExportEnabled() {
  els.exportBtn.disabled = state.busy || !state.selectedId;
  els.exportPagedBtn.disabled = state.busy || !state.selectedId;
}

function setBusy(busy) {
  state.busy = busy;
  document.body.classList.toggle("is-busy", busy);
  for (const button of ACTION_BUTTONS) {
    button.disabled = busy;
  }
  updateExportEnabled();
}

async function runAction(action) {
  if (state.busy) {
    return;
  }
  setBusy(true);
  try {
    await action();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(false);
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ---------- Tab access ----------

class AccessError extends Error {
  constructor(message, canGrant) {
    super(message);
    this.canGrant = canGrant;
  }
}

function showError(err) {
  const message = err?.message || String(err);
  setStatus(message, "error");
  els.grantBtn.hidden = !(err instanceof AccessError && err.canGrant);
  if (!state.scanned) {
    els.loadingState.hidden = true;
  }
}

function toAccessError(error) {
  const text = String(error?.message || error || "");
  if (/chrome:\/\/|chrome-extension:\/\/|extensions gallery|webstore|edge:\/\//i.test(text)) {
    return new AccessError("This page is protected by the browser and can't be scraped.", false);
  }
  if (/cannot access|permission/i.test(text)) {
    return new AccessError(
      "No access to this page. Click the Data Scraper toolbar icon while on this tab, or allow all sites below.",
      true
    );
  }
  return error instanceof Error ? error : new Error(text);
}

function isNoReceiverError(error) {
  const text = String(error?.message || error || "").toLowerCase();
  return text.includes("receiving end does not exist") || text.includes("could not establish connection");
}

async function queryActiveTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number") {
    throw new Error("No active tab found.");
  }
  return tab.id;
}

async function currentTabId() {
  if (typeof state.tabId !== "number") {
    state.tabId = await queryActiveTabId();
  }
  return state.tabId;
}

async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["scripts/content.js"] });
  } catch (error) {
    throw toAccessError(error);
  }
}

// Every operation captures its tabId up front, so switching tabs mid-way can't redirect it.
async function sendToTab(tabId, message) {
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!isNoReceiverError(error)) {
      throw error;
    }
    await injectContentScript(tabId);
    response = await chrome.tabs.sendMessage(tabId, message);
  }
  ensureSession(tabId);
  return response;
}

async function sendToTabWithRetry(tabId, message, { attempts = 18, delayMs = 350, retryOnFailure = false } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await sendToTab(tabId, message);
      if (response && response.ok !== false) {
        return response;
      }
      if (!retryOnFailure) {
        return response;
      }
      lastError = new Error(response?.error || "Request failed.");
    } catch (error) {
      if (error instanceof AccessError && !error.canGrant) {
        throw error;
      }
      lastError = error;
    }
    await sleep(delayMs);
  }
  throw lastError || new Error("Timed out waiting for the page to be ready.");
}

// Best-effort messages (hover highlights) that must never surface errors.
function sendQuietly(message) {
  if (typeof state.tabId !== "number" || !state.scanned) {
    return;
  }
  chrome.tabs.sendMessage(state.tabId, message).catch(() => {
  });
}

// A port to the page lets the content script clean up (pick mode, highlights, DOM observer)
// as soon as the panel closes or moves to another tab.
function ensureSession(tabId) {
  if (state.sessionPort && state.sessionTabId === tabId) {
    return;
  }
  closeSession();
  try {
    const port = chrome.tabs.connect(tabId, { name: "dscrape-session" });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (state.sessionPort === port) {
        state.sessionPort = null;
        state.sessionTabId = null;
      }
    });
    state.sessionPort = port;
    state.sessionTabId = tabId;
  } catch (_) {
    state.sessionPort = null;
    state.sessionTabId = null;
  }
}

function closeSession() {
  if (state.sessionPort) {
    try {
      state.sessionPort.disconnect();
    } catch (_) {
    }
  }
  state.sessionPort = null;
  state.sessionTabId = null;
}

// ---------- CSV ----------

const FORMULA_START = /^[=+\-@\t\r＝＋－＠]/;
const PLAIN_NUMBER = /^[-+]?\d+([.,\s]\d+)*%?$/;

function escapeCsvCell(value, delimiter) {
  let text = String(value ?? "");
  // Neutralise spreadsheet formulas, but leave plain numbers like -12.5 numeric.
  if (FORMULA_START.test(text) && !PLAIN_NUMBER.test(text)) {
    text = `'${text}`;
  }
  if (text.includes(delimiter) || /["\n\r]/.test(text)) {
    text = `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function buildCsv(headers, rows, delimiter) {
  const allRows = [];
  if (Array.isArray(headers) && headers.length > 0) {
    allRows.push(headers);
  }
  allRows.push(...rows);
  return allRows.map((row) => row.map((cell) => escapeCsvCell(cell, delimiter)).join(delimiter)).join("\r\n");
}

function selectedDelimiter() {
  const value = radioValue("delimiter");
  return value === "tab" ? "\t" : value === ";" ? ";" : ",";
}

function exportFileName(host, paged, delimiter) {
  const safeHost = String(host || "page").replace(/[^a-z0-9-]+/gi, "-") || "page";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ext = delimiter === "\t" ? "tsv" : "csv";
  return `${safeHost}-${stamp}${paged ? "-paged" : ""}.${ext}`;
}

function downloadCsv(headers, rows, host, paged) {
  const delimiter = selectedDelimiter();
  // BOM so Excel reads the file as UTF-8 (accented characters stay intact).
  const csvText = `﻿${buildCsv(headers, rows, delimiter)}`;
  const filename = exportFileName(host, paged, delimiter);
  const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return filename;
}

function applyColumnSelection(candidateId, headers, rows) {
  const selection = state.columnSelection;
  if (!selection || selection.candidateId !== candidateId || selection.keep.every(Boolean)) {
    return { headers, rows };
  }
  const indexes = selection.keep.map((keep, idx) => (keep ? idx : -1)).filter((idx) => idx >= 0);
  return {
    headers: indexes.map((idx) => headers[idx] ?? ""),
    rows: rows.map((row) => indexes.map((idx) => row[idx] ?? ""))
  };
}

function dedupeRows(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = row.join("\x00");
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

// ---------- Rendering: candidate list ----------

function svgIcon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.appendChild(use);
  return svg;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function candidateKind(candidate) {
  return STRATEGY_LABELS[candidate.type === "native" ? "native" : candidate.strategy] || "Data block";
}

function candidateTitle(candidate, index) {
  return candidate.type === "native" ? `Table ${index + 1}` : `Data block ${index + 1}`;
}

function renderCandidates(candidates) {
  const prevSelection = state.selectedId;
  state.candidates = candidates;
  state.scanned = true;
  els.loadingState.hidden = true;
  els.candidateList.innerHTML = "";

  candidates.forEach((candidate, index) => {
    const item = el("button", "candidate");
    item.type = "button";
    item.setAttribute("role", "option");
    item.dataset.id = candidate.id;
    item.setAttribute("aria-selected", "false");

    const icon = el("span", "candidate-icon");
    icon.appendChild(svgIcon(candidate.type === "native" ? "i-table" : "i-grid"));

    const main = el("span", "candidate-main");
    const title = el("span", "candidate-title", candidateTitle(candidate, index));
    title.appendChild(el("span", "candidate-kind", candidateKind(candidate)));
    main.appendChild(title);
    const headers = Array.isArray(candidate.headers) ? candidate.headers.filter(Boolean) : [];
    main.appendChild(el("span", "candidate-cols", headers.length > 0 ? headers.join(" · ") : "No column names detected"));
    if (headers.length > 0) {
      item.title = `Columns: ${headers.join(", ")}`;
    }

    const size = el("span", "candidate-size", `${candidate.rows} rows`);
    size.appendChild(el("small", "", `${candidate.cols} columns`));

    item.append(icon, main, size);
    item.addEventListener("click", () => selectCandidate(candidate.id));
    item.addEventListener("mouseenter", () => sendQuietly({ type: "highlightCandidate", candidateId: candidate.id }));
    item.addEventListener("mouseleave", () => sendQuietly({ type: "clearHighlight" }));
    item.addEventListener("keydown", onCandidateKeydown);
    els.candidateList.appendChild(item);
  });

  els.candidateCount.textContent = candidates.length > 0 ? `${candidates.length} found` : "";
  els.emptyState.hidden = candidates.length > 0;

  const preferred = candidates.find((c) => c.id === prevSelection);
  state.selectedId = preferred ? preferred.id : null;
  if (!preferred) {
    els.previewWrap.hidden = true;
  }
  markSelected();

  if (candidates.length > 0) {
    if (!preferred) {
      setStatus(`Found ${candidates.length} ${candidates.length === 1 ? "table" : "tables"}. Pick one to preview it.`, "info");
    }
  } else {
    setStatus("", "info");
  }
}

function markSelected() {
  for (const item of els.candidateList.children) {
    const selected = item.dataset.id === state.selectedId;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected || (!state.selectedId && item === els.candidateList.firstElementChild) ? 0 : -1;
  }
  updateExportEnabled();
}

function onCandidateKeydown(event) {
  const items = Array.from(els.candidateList.children);
  const index = items.indexOf(event.currentTarget);
  let next = null;
  if (event.key === "ArrowDown") {
    next = items[Math.min(items.length - 1, index + 1)];
  } else if (event.key === "ArrowUp") {
    next = items[Math.max(0, index - 1)];
  } else if (event.key === "Home") {
    next = items[0];
  } else if (event.key === "End") {
    next = items[items.length - 1];
  }
  if (next) {
    event.preventDefault();
    next.focus();
    selectCandidate(next.dataset.id);
  }
}

function selectCandidate(candidateId) {
  if (state.busy) {
    return;
  }
  state.selectedId = candidateId;
  markSelected();
  sendQuietly({ type: "highlightCandidate", candidateId, scroll: true, flashMs: 1500 });
  runAction(previewSelection);
}

function resetPanel() {
  state.candidates = [];
  state.selectedId = null;
  state.columnSelection = null;
  state.scanned = false;
  els.candidateList.innerHTML = "";
  els.candidateCount.textContent = "";
  els.emptyState.hidden = true;
  els.loadingState.hidden = false;
  els.previewWrap.hidden = true;
  els.grantBtn.hidden = true;
  updateExportEnabled();
}

// ---------- Rendering: preview ----------

function renderPreview(candidateId, preview) {
  const { headers, rows, truncated, totalRows, strategy, candidateType } = preview;
  els.previewWrap.hidden = false;
  els.previewMeta.textContent = truncated
    ? `First ${rows.length} of ${totalRows} rows`
    : `${totalRows} ${totalRows === 1 ? "row" : "rows"}`;
  els.strategyBadge.textContent = STRATEGY_LABELS[strategy] || STRATEGY_LABELS[candidateType] || "";

  if (headers.length > 0) {
    // Keep column choices when re-previewing the same table.
    const previous = state.columnSelection;
    const keep = previous && previous.candidateId === candidateId && previous.keep.length === headers.length
      ? previous.keep
      : headers.map(() => true);
    state.columnSelection = { candidateId, headers: headers.slice(), keep };
    renderColumnChips(headers);
  } else {
    els.columnSelectWrap.hidden = true;
    state.columnSelection = null;
  }

  const table = el("table", "preview-table");

  if (headers.length > 0) {
    const thead = el("thead");
    const tr = el("tr");
    headers.forEach((h, idx) => {
      const th = el("th", "", h || `Column ${idx + 1}`);
      th.title = h;
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    table.appendChild(thead);
  }

  const tbody = el("tbody");
  for (const row of rows) {
    const tr = el("tr");
    for (const cell of row) {
      const td = el("td", "", cell);
      td.title = cell;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  els.previewTableWrap.innerHTML = "";
  els.previewTableWrap.appendChild(table);
  updateColumnState();
}

function renderColumnChips(headers) {
  els.columnSelectWrap.hidden = false;
  els.columnCheckboxes.innerHTML = "";
  headers.forEach((header, idx) => {
    const chip = el("label", "chip");
    const input = el("input");
    input.type = "checkbox";
    input.checked = state.columnSelection.keep[idx];
    input.addEventListener("change", (e) => {
      if (state.columnSelection) {
        state.columnSelection.keep[idx] = e.target.checked;
        updateColumnState();
      }
    });
    chip.append(input, svgIcon("i-check"), el("span", "", header || `Column ${idx + 1}`));
    chip.title = header || `Column ${idx + 1}`;
    els.columnCheckboxes.appendChild(chip);
  });
}

// Dim unselected columns in the preview and update the counter / toggle text.
function updateColumnState() {
  const selection = state.columnSelection;
  if (!selection) {
    return;
  }
  const kept = selection.keep.filter(Boolean).length;
  els.columnCount.textContent = `(${kept} of ${selection.keep.length})`;
  els.toggleAllColsBtn.textContent = kept === selection.keep.length ? "Deselect all" : "Select all";
  for (const row of els.previewTableWrap.querySelectorAll("tr")) {
    Array.from(row.children).forEach((cell, idx) => {
      cell.classList.toggle("col-off", selection.keep[idx] === false);
    });
  }
}

function toggleAllColumns() {
  const selection = state.columnSelection;
  if (!selection) {
    return;
  }
  const selectAll = !selection.keep.every(Boolean);
  selection.keep = selection.keep.map(() => selectAll);
  els.columnCheckboxes.querySelectorAll("input").forEach((input) => {
    input.checked = selectAll;
  });
  updateColumnState();
}

// ---------- Actions ----------

async function scanPage() {
  const tabId = await currentTabId();
  setStatus("Scanning the page…", "busy");
  els.grantBtn.hidden = true;
  if (!state.scanned) {
    els.loadingState.hidden = false;
  }

  const response = await sendToTab(tabId, { type: "scanCandidates" });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Scan failed.");
  }

  renderCandidates(response.candidates);

  if (els.autoRefreshToggle.checked) {
    await sendToTab(tabId, { type: "startDynamicWatch" });
  }
}

async function pickOnPage() {
  const tabId = await currentTabId();
  setStatus("Click a highlighted table on the page. Press Esc to cancel.", "busy");
  const response = await sendToTab(tabId, { type: "startPickMode" });

  if (!response || !response.ok) {
    throw new Error(response?.error || "Pick mode failed.");
  }

  if (!response.selectedId) {
    setStatus("Selection canceled.", "info");
    return;
  }

  if (!state.candidates.some((c) => c.id === response.selectedId)) {
    await scanPage();
  }

  state.selectedId = response.selectedId;
  markSelected();
  els.candidateList.querySelector(`[aria-selected="true"]`)?.scrollIntoView({ block: "nearest" });
  await previewSelection();
}

async function previewSelection() {
  const tabId = await currentTabId();
  const candidateId = state.selectedId;
  if (!candidateId) {
    throw new Error("Select a table first.");
  }

  setStatus("Loading preview…", "busy");
  const response = await sendToTab(tabId, { type: "previewCandidate", candidateId, maxRows: 20 });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Preview failed.");
  }

  renderPreview(candidateId, response);
  setStatus(`Ready to export ${response.totalRows} ${response.totalRows === 1 ? "row" : "rows"}.`, "info");
}

async function exportSelection() {
  const tabId = await currentTabId();
  const candidateId = state.selectedId;
  if (!candidateId) {
    throw new Error("Select a table first.");
  }

  setStatus("Creating CSV…", "busy");
  const response = await sendToTab(tabId, { type: "extractCandidate", candidateId });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Export failed.");
  }

  const { headers, rows } = applyColumnSelection(candidateId, response.headers, response.rows);
  const filename = downloadCsv(headers, rows, response.host, false);
  setStatus(`Saved ${rows.length} rows to ${filename}`, "ok");
}

async function exportPagedSelection() {
  const tabId = await currentTabId();
  const candidateId = state.selectedId;
  if (!candidateId) {
    throw new Error("Select a table first.");
  }

  const maxPages = Math.max(1, Number(els.maxPagesInput.value || 5));
  const maxWaitMs = Math.max(3000, Number(els.waitMsInput.value || 8000));
  const pageMode = radioValue("pageMode") || "next";
  const nextSelector = (els.nextSelectorInput.value || "").trim();
  const pageSelector = (els.pageSelectorInput.value || "").trim();
  const startPage = Math.max(1, Number(els.startPageInput.value || 1));
  const selectedCandidate = state.candidates.find((candidate) => candidate.id === candidateId);
  if (!selectedCandidate) {
    throw new Error("The selected table is no longer on the page. Scan again.");
  }

  const dedupeEnabled = els.dedupeToggle.checked;
  const autoStopEnabled = els.autoStopToggle.checked;

  // Fingerprint used to find the same table again after each page change.
  const candidateTemplate = {
    id: selectedCandidate.id,
    type: selectedCandidate.type,
    strategy: selectedCandidate.strategy || "",
    selector: selectedCandidate.selector || "",
    cols: selectedCandidate.cols || 0,
    headers: selectedCandidate.headers || []
  };

  const collectPage = () => sendToTabWithRetry(
    tabId,
    { type: "collectCandidatePage", candidateTemplate },
    { retryOnFailure: true }
  );

  let headers = [];
  let host = "";
  const allRows = [];
  let pagesCollected = 0;
  let previousSignature = null;
  let stopReason = "";
  let nextPageNumber = pageMode === "page-number" ? startPage + 1 : null;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    setStatus(`Page ${pageIndex + 1} of up to ${maxPages} · ${allRows.length} rows so far…`, "busy");
    const page = previousSignature === null
      ? await collectPage()
      : await waitForNewPage(collectPage, previousSignature, maxWaitMs);
    if (!page) {
      stopReason = "the page stopped changing";
      break;
    }
    if (!page.ok) {
      throw new Error(page.error || "Paged export failed.");
    }

    if (headers.length === 0 && Array.isArray(page.headers) && page.headers.length > 0) {
      headers = page.headers;
    }
    host = host || page.host || "";
    if (Array.isArray(page.rows)) {
      allRows.push(...page.rows);
    }
    previousSignature = JSON.stringify(page.rows || []);
    pagesCollected += 1;

    if (pageIndex === maxPages - 1) {
      stopReason = "max pages reached";
      break;
    }

    const advanceResponse = await sendToTabWithRetry(tabId, {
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
      stopReason = "last page reached";
      break;
    }

    if (pageMode === "page-number") {
      nextPageNumber = (advanceResponse.page || nextPageNumber) + 1;
    }
  }

  if (pagesCollected === 0) {
    throw new Error("No pages collected for export.");
  }

  const filtered = applyColumnSelection(candidateId, headers, allRows);
  const rows = dedupeEnabled ? dedupeRows(filtered.rows) : filtered.rows;
  const filename = downloadCsv(filtered.headers, rows, host, true);

  setStatus(
    `Saved ${rows.length} rows from ${pagesCollected} ${pagesCollected === 1 ? "page" : "pages"} to ${filename}`
    + `${stopReason ? ` (${stopReason})` : ""}`,
    "ok"
  );
}

// After clicking "next", poll until the table shows different rows and has stopped
// changing (two identical reads in a row). Returns null if nothing changed in time.
async function waitForNewPage(collectPage, previousSignature, maxWaitMs) {
  const deadline = Date.now() + maxWaitMs;
  let candidate = null;
  let lastChanged = null;
  await sleep(300);
  while (Date.now() < deadline) {
    let page;
    try {
      page = await collectPage();
    } catch (_) {
      page = null; // page may be mid-navigation
    }
    if (page && page.ok && page.rows.length > 0) {
      const signature = JSON.stringify(page.rows);
      if (signature !== previousSignature) {
        if (candidate && candidate.signature === signature) {
          return page;
        }
        candidate = { signature };
        lastChanged = page;
        await sleep(250);
        continue;
      }
    }
    candidate = null;
    await sleep(300);
  }
  // Content that never settles (e.g. a live counter) still counts as a new page.
  return lastChanged;
}

async function pickNextButtonOnPage() {
  const tabId = await currentTabId();
  setStatus("Click the “Next” button on the page. Press Esc to cancel.", "busy");
  const response = await sendToTab(tabId, { type: "startPickNextMode" });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Could not pick the next button.");
  }

  if (response.selector === null || response.selector === undefined) {
    setStatus("Canceled.", "info");
    return;
  }

  els.nextSelectorInput.value = response.selector;
  setStatus(
    response.selector ? "Next button saved." : "That button is already found automatically, no selector needed.",
    "ok"
  );
}

async function pickPageNumberOnPage() {
  const tabId = await currentTabId();
  setStatus("Click a page number on the page. Press Esc to cancel.", "busy");
  const response = await sendToTab(tabId, { type: "startPickPageMode" });
  if (!response || !response.ok) {
    throw new Error(response?.error || "Could not pick a page number.");
  }

  if (response.selector === null || response.selector === undefined) {
    setStatus("Canceled.", "info");
    return;
  }

  els.pageSelectorInput.value = response.selector;
  if (typeof response.pageNumber === "number" && Number.isFinite(response.pageNumber)) {
    els.startPageInput.value = String(response.pageNumber);
  }
  setStatus("Page number buttons saved.", "ok");
}

async function grantAllSites() {
  // Must be called directly from the click handler (user gesture).
  const granted = await chrome.permissions.request({ origins: ["<all_urls>"] });
  if (!granted) {
    setStatus("Access not granted.", "error");
    return;
  }
  els.grantBtn.hidden = true;
  await runAction(scanPage);
}

// ---------- Events ----------

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "candidatesUpdated") {
    return;
  }
  if (!state.autoRefreshEnabled || state.busy) {
    return;
  }
  if (sender?.tab?.id !== state.tabId) {
    return;
  }
  if (Array.isArray(message.candidates)) {
    renderCandidates(message.candidates);
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (windowId !== state.windowId || tabId === state.tabId) {
    return;
  }
  state.tabId = tabId;
  if (state.busy) {
    // A running export keeps using the tab it started on.
    return;
  }
  closeSession();
  resetPanel();
  runAction(scanPage);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== state.tabId || changeInfo.status !== "complete" || state.busy) {
    return;
  }
  resetPanel();
  runAction(scanPage);
});

els.scanBtn.addEventListener("click", () => runAction(scanPage));
els.pickBtn.addEventListener("click", () => runAction(pickOnPage));
els.exportBtn.addEventListener("click", () => runAction(exportSelection));
els.exportPagedBtn.addEventListener("click", () => runAction(exportPagedSelection));
els.pickNextBtn.addEventListener("click", () => runAction(pickNextButtonOnPage));
els.pickPageBtn.addEventListener("click", () => runAction(pickPageNumberOnPage));
els.toggleAllColsBtn.addEventListener("click", toggleAllColumns);
els.grantBtn.addEventListener("click", () => {
  grantAllSites().catch(showError);
});
els.candidateList.addEventListener("mouseleave", () => sendQuietly({ type: "clearHighlight" }));

els.autoRefreshToggle.addEventListener("change", async () => {
  state.autoRefreshEnabled = els.autoRefreshToggle.checked;
  savePrefs();
  try {
    const tabId = await currentTabId();
    await sendToTab(tabId, { type: state.autoRefreshEnabled ? "startDynamicWatch" : "stopDynamicWatch" });
  } catch (_) {
    setStatus("Could not change auto-update on this page.", "error");
  }
});

for (const input of document.querySelectorAll('input[name="pageMode"]')) {
  input.addEventListener("change", () => {
    updatePageModeFields();
    savePrefs();
  });
}

for (const input of [
  ...document.querySelectorAll('input[name="delimiter"]'),
  els.maxPagesInput, els.waitMsInput, els.dedupeToggle, els.autoStopToggle
]) {
  input.addEventListener("change", savePrefs);
}
els.pagingDetails.addEventListener("toggle", savePrefs);

window.addEventListener("pagehide", closeSession);

applyPrefs();
updateExportEnabled();

(async () => {
  try {
    const win = await chrome.windows.getCurrent();
    state.windowId = win.id;
    state.tabId = await queryActiveTabId();
  } catch (err) {
    showError(err);
    return;
  }
  runAction(scanPage);
})();
