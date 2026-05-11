(() => {
  const EXT_NS = "data-scraper";
  const PICKABLE_ATTR = "data-dscrape-candidate-id";
  const PICKABLE_NEXT_ATTR = "data-dscrape-next";
  const PICKABLE_PAGE_ATTR = "data-dscrape-page";
  const STYLE_ID = "dscrape-style";

  let cachedCandidates = [];
  let dynamicObserver = null;
  let dynamicTimer = null;
  let dynamicLastSnapshot = "";

  function isVisible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function cssPath(el) {
    if (!(el instanceof Element)) {
      return "";
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body) {
      let part = node.nodeName.toLowerCase();
      if (node.id) {
        part += `#${CSS.escape(node.id)}`;
        parts.unshift(part);
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.nodeName === node.nodeName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(node) + 1;
          part += `:nth-of-type(${idx})`;
        }
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    parts.unshift("body");
    return parts.join(" > ");
  }

  function stableSelector(el) {
    if (!(el instanceof Element)) {
      return "";
    }

    if (el.id) {
      return `#${CSS.escape(el.id)}`;
    }

    const testId = el.getAttribute("data-testid");
    if (testId) {
      return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
    }

    const ariaLabel = cleanText(el.getAttribute("aria-label") || "");
    if (ariaLabel && ariaLabel.length <= 50) {
      return `[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
    }

    const classTokens = Array.from(el.classList)
      .filter((name) => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(name))
      .slice(0, 3);
    if (classTokens.length > 0) {
      return `${el.tagName.toLowerCase()}.${classTokens.join(".")}`;
    }

    return cssPath(el);
  }

  function dedupeByElement(items) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
      if (!item || !item.element || seen.has(item.element)) {
        continue;
      }
      seen.add(item.element);
      out.push(item);
    }
    return out;
  }

  function detectNativeTables() {
    const candidates = [];
    const tables = document.querySelectorAll("table");
    let i = 0;

    for (const table of tables) {
      if (!isVisible(table)) {
        continue;
      }
      const rows = table.querySelectorAll("tr");
      if (rows.length < 2) {
        continue;
      }
      const first = rows[0];
      const cols = first ? first.querySelectorAll("th,td").length : 0;
      if (cols < 2) {
        continue;
      }

      candidates.push({
        id: `native-${i++}`,
        type: "native",
        label: `HTML Table ${i}`,
        rows: rows.length,
        cols,
        selector: cssPath(table),
        element: table
      });
    }

    return candidates;
  }

  function getDirectAriaCells(row) {
    return Array.from(
      row.querySelectorAll(':scope > [role="cell"], :scope > [role="gridcell"], :scope > [role="columnheader"], :scope > [role="rowheader"]')
    ).filter((el) => isVisible(el));
  }

  function getAriaHeaderCells(element) {
    const directRows = Array.from(element.querySelectorAll(':scope > [role="row"]'));
    for (const row of directRows) {
      const headers = Array.from(row.querySelectorAll(':scope > [role="columnheader"], :scope > [role="rowheader"]'))
        .filter((el) => isVisible(el));
      if (headers.length > 0) {
        return headers;
      }
    }

    const rowGroups = Array.from(element.querySelectorAll(':scope > [role="rowgroup"]'));
    for (const group of rowGroups) {
      const rows = Array.from(group.querySelectorAll(':scope > [role="row"]'));
      for (const row of rows) {
        const headers = Array.from(row.querySelectorAll(':scope > [role="columnheader"], :scope > [role="rowheader"]'))
          .filter((el) => isVisible(el));
        if (headers.length > 0) {
          return headers;
        }
      }
    }

    return [];
  }

  function extractHeaderText(headerElement) {
    if (!headerElement) {
      return "";
    }
    const ariaLabel = headerElement.getAttribute("aria-label");
    if (ariaLabel) {
      return cleanText(ariaLabel);
    }
    return cleanText(headerElement.textContent);
  }

  function getAriaDataRows(element) {
    const rows = [];

    const collectRows = (sourceRows) => {
      for (const row of sourceRows) {
        if (!isVisible(row)) {
          continue;
        }
        if (row.querySelector(':scope > [role="columnheader"], :scope > [role="rowheader"]')) {
          continue;
        }
        if (getDirectAriaCells(row).length === 0) {
          continue;
        }
        rows.push(row);
      }
    };

    collectRows(Array.from(element.querySelectorAll(':scope > [role="row"]')));

    for (const group of Array.from(element.querySelectorAll(':scope > [role="rowgroup"]'))) {
      collectRows(Array.from(group.querySelectorAll(':scope > [role="row"]')));
    }

    rows.sort((a, b) => Number(a.getAttribute("aria-rowindex") || "0") - Number(b.getAttribute("aria-rowindex") || "0"));
    return dedupeByElement(rows.map((element) => ({ element }))).map((item) => item.element);
  }

  function estimateDivRowsAndCols(container) {
    const roleRows = getAriaDataRows(container);
    if (roleRows.length > 1) {
      const headerCells = getAriaHeaderCells(container);
      let maxCols = 0;
      for (const row of roleRows) {
        const cols = getDirectAriaCells(row).length;
        if (cols > maxCols) {
          maxCols = cols;
        }
      }
      if (headerCells.length > maxCols) {
        maxCols = headerCells.length;
      }
      if (maxCols > 1) {
        return { rows: roleRows.length, cols: maxCols, strategy: "aria-rows" };
      }
    }

    const children = Array.from(container.children).filter((el) => isVisible(el));
    if (children.length > 2) {
      const childWidths = children.map((child) => child.children.length).filter((n) => n > 1);
      if (childWidths.length > 0) {
        const cols = Math.max(...childWidths);
        if (cols > 1) {
          return { rows: children.length, cols, strategy: "direct-children" };
        }
      }
    }

    const cells = container.querySelectorAll(':scope [role="gridcell"], :scope [role="cell"], :scope .cell, :scope [class*="col" i]');
    if (cells.length > 6) {
      const tops = [];
      for (const cell of cells) {
        const top = Math.round(cell.getBoundingClientRect().top);
        if (!tops.includes(top)) {
          tops.push(top);
        }
      }
      const rows = tops.length;
      if (rows > 1) {
        const cols = Math.ceil(cells.length / rows);
        return { rows, cols, strategy: "position-group" };
      }
    }

    return null;
  }

  function detectDivTables() {
    const buckets = [
      '[role="table"]',
      '[role="grid"]',
      '[class*="table" i]',
      '[class*="grid" i]',
      '[data-testid*="table" i]'
    ];

    const all = buckets.flatMap((selector) => Array.from(document.querySelectorAll(selector)));
    const unique = Array.from(new Set(all));
    const out = [];
    let i = 0;

    for (const element of unique) {
      if (!isVisible(element)) {
        continue;
      }
      if (element.tagName.toLowerCase() === "table") {
        continue;
      }

      const est = estimateDivRowsAndCols(element);
      if (!est || est.rows < 2 || est.cols < 2) {
        continue;
      }

      out.push({
        id: `div-${i++}`,
        type: "div",
        label: `Div Table ${i}`,
        rows: est.rows,
        cols: est.cols,
        strategy: est.strategy,
        headers: est.strategy === "aria-rows"
          ? getAriaHeaderCells(element).map((cell) => extractHeaderText(cell))
          : [],
        selector: cssPath(element),
        element
      });
    }

    return out;
  }

  function normalizeRows(rows) {
    const cleaned = rows
      .map((row) => row.map(cleanText))
      .filter((row) => row.some((cell) => cell.length > 0));

    const width = cleaned.reduce((max, row) => Math.max(max, row.length), 0);
    return cleaned.map((row) => {
      const next = row.slice();
      while (next.length < width) {
        next.push("");
      }
      return next;
    });
  }

  function extractNative(element) {
    const rawRows = [];
    const trList = element.querySelectorAll("tr");
    for (const tr of trList) {
      if (!isVisible(tr)) {
        continue;
      }
      const row = [];
      const cells = tr.querySelectorAll("th,td");
      for (const cell of cells) {
        const colspan = Number(cell.getAttribute("colspan") || "1");
        row.push(cleanText(cell.textContent));
        for (let i = 1; i < colspan; i += 1) {
          row.push("");
        }
      }
      rawRows.push(row);
    }
    return normalizeRows(rawRows);
  }

  function extractDivAriaRows(element) {
    const rows = [];
    const roleRows = getAriaDataRows(element);
    for (const roleRow of roleRows) {
      const cells = getDirectAriaCells(roleRow);
      if (cells.length === 0) {
        continue;
      }
      rows.push(Array.from(cells).map((c) => cleanText(c.textContent)));
    }
    return normalizeRows(rows);
  }

  function extractDivChildren(element) {
    const rows = [];
    const children = Array.from(element.children).filter((el) => isVisible(el));
    for (const child of children) {
      const rowCells = Array.from(child.children).filter((el) => isVisible(el));
      if (rowCells.length < 2) {
        continue;
      }
      rows.push(rowCells.map((c) => cleanText(c.textContent)));
    }
    return normalizeRows(rows);
  }

  function extractDivPosition(element) {
    const cells = Array.from(
      element.querySelectorAll(':scope [role="gridcell"], :scope [role="cell"], :scope .cell, :scope [class*="col" i]')
    ).filter((el) => isVisible(el));

    const grouped = new Map();
    for (const cell of cells) {
      const top = Math.round(cell.getBoundingClientRect().top);
      if (!grouped.has(top)) {
        grouped.set(top, []);
      }
      grouped.get(top).push(cell);
    }

    const orderedTops = Array.from(grouped.keys()).sort((a, b) => a - b);
    const rows = orderedTops.map((top) => {
      const rowCells = grouped
        .get(top)
        .slice()
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      return rowCells.map((c) => cleanText(c.textContent));
    });

    return normalizeRows(rows);
  }

  function extractRows(candidate) {
    const element = candidate?.element;
    if (!element) {
      return [];
    }

    if (candidate.type === "native") {
      return extractNative(element);
    }

    if (candidate.strategy === "aria-rows") {
      return extractDivAriaRows(element);
    }
    if (candidate.strategy === "direct-children") {
      return extractDivChildren(element);
    }
    return extractDivPosition(element);
  }

  function splitHeaders(rows) {
    if (rows.length === 0) {
      return { headers: [], body: [] };
    }

    const first = rows[0];
    const hasHeaderLikeCells = first.every((c) => c.length > 0);
    if (!hasHeaderLikeCells) {
      return {
        headers: first.map((_, idx) => `Column ${idx + 1}`),
        body: rows
      };
    }

    return {
      headers: first,
      body: rows.slice(1)
    };
  }

  function pruneControlColumns(headers, body) {
    const width = Math.max(headers.length, ...body.map((row) => row.length), 0);
    if (width === 0) {
      return { headers, body };
    }

    const keepIndexes = [];
    for (let idx = 0; idx < width; idx += 1) {
      const headerValue = cleanText(headers[idx] || "");
      const bodyHasValue = body.some((row) => cleanText(row[idx] || "").length > 0);
      if (headerValue.length > 0 || bodyHasValue) {
        keepIndexes.push(idx);
      }
    }

    return {
      headers: keepIndexes.map((idx) => headers[idx] || ""),
      body: body.map((row) => keepIndexes.map((idx) => row[idx] || ""))
    };
  }

  function splitCandidateData(candidate, rows) {
    const explicitHeaders = Array.isArray(candidate.headers) ? candidate.headers.filter((header, idx, arr) => idx < arr.length) : [];
    const split = explicitHeaders.length > 0
      ? { headers: explicitHeaders, body: rows }
      : splitHeaders(rows);

    return pruneControlColumns(split.headers, split.body);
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
    if (headers.length > 0) {
      allRows.push(headers);
    }
    allRows.push(...rows);
    return allRows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
  }

  function downloadCsvFile(csvText, filename) {
    const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";
    document.documentElement.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function fileNameForExport() {
    const host = window.location.hostname.replace(/\./g, "-") || "page";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return `${host}-${stamp}.csv`;
  }

  function fileNameForPagedExport() {
    const host = window.location.hostname.replace(/\./g, "-") || "page";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return `${host}-${stamp}-paged.csv`;
  }

  function toPublicCandidate(item) {
    let headers = [];
    if (item.type === "native") {
      const rows = extractRows(item);
      const split = splitCandidateData(item, rows);
      headers = split.headers.slice(0, 5);
    } else if (item.strategy === "aria-rows") {
      const ariaHeaders = getAriaHeaderCells(item.element).map((cell) => extractHeaderText(cell));
      headers = ariaHeaders.slice(0, 5);
    } else if (item.headers && Array.isArray(item.headers)) {
      headers = item.headers.slice(0, 5);
    }
    return {
      id: item.id,
      type: item.type,
      label: item.label,
      rows: item.rows,
      cols: item.cols,
      strategy: item.strategy,
      selector: item.selector,
      headers: headers
    };
  }

  function scanCandidates() {
    const native = detectNativeTables();
    const divs = detectDivTables();
    const merged = dedupeByElement([...native, ...divs]);
    cachedCandidates = merged;

    return merged.map((item) => toPublicCandidate(item));
  }

  function ensureCandidates() {
    if (cachedCandidates.length === 0) {
      scanCandidates();
    }
    return cachedCandidates;
  }

  function findCandidateById(id) {
    return ensureCandidates().find((candidate) => candidate.id === id) || null;
  }

  function candidateTemplate(candidate) {
    return {
      type: candidate.type,
      strategy: candidate.strategy || "",
      selector: candidate.selector || "",
      cols: candidate.cols || 0
    };
  }

  function findBestCandidateMatch(template) {
    const current = ensureCandidates();
    if (current.length === 0) {
      return null;
    }

    const exactSelector = current.find(
      (c) => c.selector && template.selector && c.selector === template.selector && c.type === template.type
    );
    if (exactSelector) {
      return exactSelector;
    }

    const sameShape = current.find(
      (c) => c.type === template.type && (c.strategy || "") === template.strategy && c.cols === template.cols
    );
    if (sameShape) {
      return sameShape;
    }

    return current[0] || null;
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  function pageSnapshot() {
    const url = window.location.href;
    const title = document.title || "";
    const bodyLen = document.body ? document.body.innerText.length : 0;
    return `${url}|${title}|${bodyLen}`;
  }

  function paginationControlCandidates() {
    return Array.from(
      document.querySelectorAll(
        "a,button,[role='button'],li.kds-arrow-right,li.kds-arrow-left,li.pagination-item,.kds-pagination-container li,[aria-label*='next' i],[title*='next' i]"
      )
    );
  }

  function isDisabledPaginationControl(el) {
    const cls = (el.className || "").toString().toLowerCase();
    return el.getAttribute("aria-disabled") === "true"
      || el.hasAttribute("disabled")
      || cls.includes("disabled")
      || cls.includes("kds-pagination-disable");
  }

  function clickPaginationElement(control) {
    if (!(control instanceof Element)) {
      return;
    }

    const interactiveChild = control.matches("a,button,[role='button']")
      ? control
      : control.querySelector("a,button,[role='button']");

    if (interactiveChild instanceof HTMLElement) {
      interactiveChild.click();
      return;
    }

    if (control instanceof HTMLElement) {
      control.click();
    }
  }

  function paginationPageCandidates(pageSelector) {
    const elements = pageSelector
      ? Array.from(document.querySelectorAll(pageSelector))
      : Array.from(document.querySelectorAll("li.pagination-item, .pagination-item, .kds-pagination-container li"));

    return elements.filter((el) => {
      if (!isVisible(el) || isDisabledPaginationControl(el)) {
        return false;
      }
      const text = cleanText(el.textContent);
      return /^\d+$/.test(text);
    });
  }

  function currentSelectedPageNumber(pageSelector) {
    const selected = pageSelector
      ? Array.from(document.querySelectorAll(pageSelector)).find((el) => el.matches(".selected, [aria-current='page']"))
      : document.querySelector("li.pagination-item.selected, .pagination-item.selected, [aria-current='page']");

    if (!selected) {
      return null;
    }

    const text = cleanText(selected.textContent);
    const pageNumber = Number(text);
    return Number.isFinite(pageNumber) ? pageNumber : null;
  }

  function pageNumberControl(pageNumber, pageSelector) {
    return paginationPageCandidates(pageSelector).find((el) => Number(cleanText(el.textContent)) === pageNumber) || null;
  }

  async function clickPageNumberAndWait(pageNumber, pageSelector, waitMs) {
    const control = pageNumberControl(pageNumber, pageSelector);
    if (!control) {
      return false;
    }

    const before = pageSnapshot();
    clickPaginationElement(control);
    await waitForDomChange(before, waitMs);
    return true;
  }

  async function waitForDomChange(beforeSnapshot, waitMs) {
    const timeoutAt = Date.now() + Math.max(1200, waitMs * 3);
    while (Date.now() < timeoutAt) {
      await sleep(150);
      if (pageSnapshot() !== beforeSnapshot) {
        await sleep(waitMs);
        return true;
      }
    }
    await sleep(waitMs);
    return false;
  }

  function autoNextControl() {
    const candidates = paginationControlCandidates();

    for (const el of candidates) {
      if (!isVisible(el)) {
        continue;
      }
      const text = cleanText(el.textContent).toLowerCase();
      const aria = (el.getAttribute("aria-label") || "").toLowerCase();
      const rel = (el.getAttribute("rel") || "").toLowerCase();
      const cls = (el.className || "").toString().toLowerCase();
      const disabled = isDisabledPaginationControl(el);

      if (disabled) {
        continue;
      }

      if (
        rel === "next"
        || text === "next"
        || text.includes("next")
        || aria.includes("next")
        || text === ">"
        || text === "»"
        || cls.includes("arrow-right")
        || cls.includes("pagination-next")
      ) {
        return el;
      }
    }

    const selectedPage = document.querySelector("li.pagination-item.selected, .pagination-item.selected");
    if (selectedPage && selectedPage.parentElement) {
      let sibling = selectedPage.nextElementSibling;
      while (sibling) {
        if (
          sibling.matches("li.pagination-item, .pagination-item, li.kds-arrow-right")
          && isVisible(sibling)
          && !isDisabledPaginationControl(sibling)
        ) {
          return sibling;
        }
        sibling = sibling.nextElementSibling;
      }
    }

    return null;
  }

  async function clickNextAndWait(nextSelector, waitMs) {
    let control = null;
    if (nextSelector) {
      control = document.querySelector(nextSelector);
      if (control && !isVisible(control)) {
        control = null;
      }
    }
    if (!control) {
      control = autoNextControl();
    }
    if (!control) {
      return false;
    }

    const before = pageSnapshot();
    clickPaginationElement(control);
    await waitForDomChange(before, waitMs);
    return true;
  }

  function collectCandidatePage(template) {
    scanCandidates();
    const currentCandidate = findBestCandidateMatch(template || {});
    if (!currentCandidate) {
      throw new Error("Candidate not found on current page.");
    }

    const rows = extractRows(currentCandidate);
    const split = splitCandidateData(currentCandidate, rows);
    return {
      ok: true,
      headers: split.headers,
      rows: split.body,
      strategy: currentCandidate.strategy || "native-table",
      candidateType: currentCandidate.type
    };
  }

  function advancePagination(pageMode, nextSelector, pageSelector, targetPageNumber, autoStop) {
    const normalizedMode = pageMode === "page-number" ? "page-number" : "next";
    const beforeSnapshot = pageSnapshot();
    
    if (normalizedMode === "page-number") {
      const control = pageNumberControl(Math.max(1, Number(targetPageNumber || 1)), pageSelector || "");
      if (!control) {
        return { ok: true, moved: false };
      }
      
      if (autoStop && isDisabledPaginationControl(control)) {
        return { ok: true, moved: false };
      }
      
      clickPaginationElement(control);
      return { ok: true, moved: true };
    }

    let control = null;
    if (nextSelector) {
      control = document.querySelector(nextSelector);
      if (control && !isVisible(control)) {
        control = null;
      }
    }

    if (!control) {
      control = autoNextControl();
    }

    if (!control) {
      return { ok: true, moved: false };
    }

    if (autoStop && isDisabledPaginationControl(control)) {
      return { ok: true, moved: false };
    }

    clickPaginationElement(control);
    return { ok: true, moved: true };
  }

  async function exportPaged(candidateId, maxPages, waitMs, nextSelector, pageMode, pageSelector, startPage) {
    const firstCandidate = findCandidateById(candidateId);
    if (!firstCandidate) {
      throw new Error("Candidate not found.");
    }

    const template = candidateTemplate(firstCandidate);
    let headers = [];
    const allRows = [];
    let pagesCollected = 0;
    const normalizedMode = pageMode === "page-number" ? "page-number" : "next";
    let nextPageNumber = normalizedMode === "page-number"
      ? Math.max(1, Number(startPage || currentSelectedPageNumber(pageSelector) || 1))
      : null;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      if (normalizedMode === "page-number" && pageIndex > 0) {
        const movedByNumber = await clickPageNumberAndWait(nextPageNumber, pageSelector, waitMs);
        if (!movedByNumber) {
          break;
        }
      }

      scanCandidates();
      const currentCandidate = findBestCandidateMatch(template);
      if (!currentCandidate) {
        break;
      }

      const rows = extractRows(currentCandidate);
      const split = splitCandidateData(currentCandidate, rows);
      if (headers.length === 0 && split.headers.length > 0) {
        headers = split.headers;
      }
      allRows.push(...split.body);
      pagesCollected += 1;

       if (normalizedMode === "page-number") {
        nextPageNumber += 1;
      }

      if (pageIndex === maxPages - 1) {
        break;
      }

      if (normalizedMode === "next") {
        const moved = await clickNextAndWait(nextSelector, waitMs);
        if (!moved) {
          break;
        }
      }
    }

    if (pagesCollected === 0) {
      throw new Error("No pages collected for export.");
    }

    const csv = buildCsv(headers, allRows);
    const filename = fileNameForPagedExport();
    downloadCsvFile(csv, filename);
    return {
      ok: true,
      filename,
      pagesCollected,
      rowsCollected: allRows.length
    };
  }

  function dynamicSnapshot(candidates) {
    return JSON.stringify(
      candidates.map((c) => ({
        type: c.type,
        rows: c.rows,
        cols: c.cols,
        selector: c.selector,
        strategy: c.strategy || ""
      }))
    );
  }

  function stopDynamicWatch() {
    if (dynamicObserver) {
      dynamicObserver.disconnect();
      dynamicObserver = null;
    }
    if (dynamicTimer) {
      clearTimeout(dynamicTimer);
      dynamicTimer = null;
    }
  }

  function startDynamicWatch() {
    if (dynamicObserver) {
      return { ok: true };
    }

    const initial = scanCandidates();
    dynamicLastSnapshot = dynamicSnapshot(initial);

    if (!document.body) {
      return { ok: false, error: "Page body is not ready." };
    }

    dynamicObserver = new MutationObserver(() => {
      if (dynamicTimer) {
        clearTimeout(dynamicTimer);
      }
      dynamicTimer = setTimeout(() => {
        const latest = scanCandidates();
        const snapshot = dynamicSnapshot(latest);
        if (snapshot === dynamicLastSnapshot) {
          return;
        }
        dynamicLastSnapshot = snapshot;
        chrome.runtime.sendMessage({
          type: "candidatesUpdated",
          candidates: latest
        }).catch(() => {
        });
      }, 350);
    });

    dynamicObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "role", "aria-hidden"]
    });

    return { ok: true };
  }

  function ensurePickStyles() {
    if (document.getElementById(STYLE_ID)) {
      return;
    }
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .dscrape-candidate {
        outline: 2px dashed #0f766e !important;
        outline-offset: 2px !important;
        cursor: crosshair !important;
      }
      .dscrape-candidate:hover {
        outline: 3px solid #ea580c !important;
      }
      .dscrape-next-target {
        outline: 2px dashed #1d4ed8 !important;
        outline-offset: 2px !important;
        cursor: pointer !important;
      }
      .dscrape-next-target:hover {
        outline: 3px solid #2563eb !important;
      }
      .dscrape-page-target {
        outline: 2px dashed #7c3aed !important;
        outline-offset: 2px !important;
        cursor: pointer !important;
      }
      .dscrape-page-target:hover {
        outline: 3px solid #9333ea !important;
      }
    `;
    document.documentElement.appendChild(style);
  }

  function clearPickDecorations() {
    const marked = document.querySelectorAll(`.${EXT_NS}`);
    for (const el of marked) {
      el.classList.remove("dscrape-candidate", "dscrape-next-target", "dscrape-page-target", EXT_NS);
      el.removeAttribute(PICKABLE_ATTR);
      el.removeAttribute(PICKABLE_NEXT_ATTR);
      el.removeAttribute(PICKABLE_PAGE_ATTR);
    }
  }

  function nextPickCandidates() {
    const controls = paginationControlCandidates();

    const unique = [];
    const seen = new Set();
    for (const control of controls) {
      if (!isVisible(control) || seen.has(control) || isDisabledPaginationControl(control)) {
        continue;
      }
      seen.add(control);
      unique.push(control);
    }
    return unique;
  }

  function pagePickCandidates() {
    const controls = paginationPageCandidates("");
    const unique = [];
    const seen = new Set();
    for (const control of controls) {
      if (seen.has(control)) {
        continue;
      }
      seen.add(control);
      unique.push(control);
    }
    return unique;
  }

  function startPickNextMode() {
    const controls = nextPickCandidates();
    if (controls.length === 0) {
      return Promise.resolve({ ok: false, error: "No visible next-like controls found." });
    }

    ensurePickStyles();
    clearPickDecorations();

    for (const control of controls) {
      control.classList.add("dscrape-next-target", EXT_NS);
      control.setAttribute(PICKABLE_NEXT_ATTR, "1");
    }

    return new Promise((resolve) => {
      const onClick = (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }

        const hit = target.closest(`[${PICKABLE_NEXT_ATTR}]`);
        if (!hit) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const selector = stableSelector(hit);
        cleanup();
        resolve({ ok: true, selector });
      };

      const onKey = (event) => {
        if (event.key === "Escape") {
          cleanup();
          resolve({ ok: true, selector: null });
        }
      };

      const cleanup = () => {
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("keydown", onKey, true);
        clearPickDecorations();
      };

      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKey, true);
    });
  }

  function startPickPageMode() {
    const controls = pagePickCandidates();
    if (controls.length === 0) {
      return Promise.resolve({ ok: false, error: "No visible numbered page items found." });
    }

    ensurePickStyles();
    clearPickDecorations();

    for (const control of controls) {
      control.classList.add("dscrape-page-target", EXT_NS);
      control.setAttribute(PICKABLE_PAGE_ATTR, "1");
    }

    return new Promise((resolve) => {
      const onClick = (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }

        const hit = target.closest(`[${PICKABLE_PAGE_ATTR}]`);
        if (!hit) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const selector = stableSelector(hit);
        const pageNumber = Number(cleanText(hit.textContent));
        cleanup();
        resolve({
          ok: true,
          selector,
          pageNumber: Number.isFinite(pageNumber) ? pageNumber : null
        });
      };

      const onKey = (event) => {
        if (event.key === "Escape") {
          cleanup();
          resolve({ ok: true, selector: null, pageNumber: null });
        }
      };

      const cleanup = () => {
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("keydown", onKey, true);
        clearPickDecorations();
      };

      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKey, true);
    });
  }

  function startPickMode() {
    const available = ensureCandidates();
    if (available.length === 0) {
      return Promise.resolve({ ok: false, error: "No candidate blocks available." });
    }

    ensurePickStyles();
    clearPickDecorations();

    for (const candidate of available) {
      candidate.element.classList.add("dscrape-candidate", EXT_NS);
      candidate.element.setAttribute(PICKABLE_ATTR, candidate.id);
    }

    return new Promise((resolve) => {
      const onClick = (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const hit = target.closest(`[${PICKABLE_ATTR}]`);
        if (!hit) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const selectedId = hit.getAttribute(PICKABLE_ATTR);
        cleanup();
        resolve({ ok: true, selectedId });
      };

      const onKey = (event) => {
        if (event.key === "Escape") {
          cleanup();
          resolve({ ok: true, selectedId: null });
        }
      };

      const cleanup = () => {
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("keydown", onKey, true);
        clearPickDecorations();
      };

      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKey, true);
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const safeReply = (payload) => {
      try {
        sendResponse(payload);
      } catch (_) {
      }
    };

    if (!message || typeof message.type !== "string") {
      safeReply({ ok: false, error: "Invalid request." });
      return false;
    }

    if (message.type === "scanCandidates") {
      try {
        const candidates = scanCandidates();
        safeReply({ ok: true, candidates });
      } catch (error) {
        safeReply({ ok: false, error: error.message || "Failed to scan candidates." });
      }
      return false;
    }

    if (message.type === "startPickMode") {
      startPickMode()
        .then((result) => safeReply(result))
        .catch((error) => safeReply({ ok: false, error: error.message || "Failed to start pick mode." }));
      return true;
    }

    if (message.type === "startPickNextMode") {
      startPickNextMode()
        .then((result) => safeReply(result))
        .catch((error) => safeReply({ ok: false, error: error.message || "Failed to start next-button pick mode." }));
      return true;
    }

    if (message.type === "startPickPageMode") {
      startPickPageMode()
        .then((result) => safeReply(result))
        .catch((error) => safeReply({ ok: false, error: error.message || "Failed to start page-number pick mode." }));
      return true;
    }

    if (message.type === "previewCandidate") {
      try {
        const candidate = findCandidateById(message.candidateId);
        if (!candidate) {
          safeReply({ ok: false, error: "Candidate not found." });
          return false;
        }

        const rows = extractRows(candidate);
        const { headers, body } = splitCandidateData(candidate, rows);
        const maxRows = Math.max(1, Number(message.maxRows || 20));
        const previewRows = body.slice(0, maxRows);
        safeReply({
          ok: true,
          preview: {
            headers,
            rows: previewRows,
            totalRows: body.length,
            truncated: body.length > previewRows.length,
            strategy: candidate.strategy || "native-table",
            candidateType: candidate.type
          }
        });
      } catch (error) {
        safeReply({ ok: false, error: error.message || "Preview failed." });
      }
      return false;
    }

    if (message.type === "exportCandidateCsvPaged") {
      exportPaged(
        message.candidateId,
        Math.max(1, Number(message.maxPages || 5)),
        Math.max(200, Number(message.waitMs || 1200)),
        cleanText(message.nextSelector || ""),
        cleanText(message.pageMode || "next"),
        cleanText(message.pageSelector || ""),
        Math.max(1, Number(message.startPage || 1))
      )
        .then((result) => safeReply(result))
        .catch((error) => safeReply({ ok: false, error: error.message || "Paged export failed." }));
      return true;
    }

    if (message.type === "collectCandidatePage") {
      try {
        safeReply(collectCandidatePage(message.candidateTemplate));
      } catch (error) {
        safeReply({ ok: false, error: error.message || "Failed to collect current page." });
      }
      return false;
    }

    if (message.type === "advancePagination") {
      try {
        safeReply(
          advancePagination(
            cleanText(message.pageMode || "next"),
            cleanText(message.nextSelector || ""),
            cleanText(message.pageSelector || ""),
            Math.max(1, Number(message.targetPageNumber || 1)),
            Boolean(message.autoStop)
          )
        );
      } catch (error) {
        safeReply({ ok: false, error: error.message || "Failed to advance pagination." });
      }
      return false;
    }

    if (message.type === "downloadCsv") {
      try {
        const csvText = String(message.csv || "");
        const filename = message.filename
          ? String(message.filename)
          : message.paged
            ? fileNameForPagedExport()
            : fileNameForExport();
        downloadCsvFile(csvText, filename);
        safeReply({ ok: true, filename });
      } catch (error) {
        safeReply({ ok: false, error: error.message || "Download failed." });
      }
      return false;
    }

    if (message.type === "startDynamicWatch") {
      safeReply(startDynamicWatch());
      return false;
    }

    if (message.type === "stopDynamicWatch") {
      stopDynamicWatch();
      safeReply({ ok: true });
      return false;
    }

    if (message.type === "exportCandidateCsv") {
      try {
        const candidate = findCandidateById(message.candidateId);
        if (!candidate) {
          safeReply({ ok: false, error: "Candidate not found." });
          return false;
        }

        const rows = extractRows(candidate);
        const { headers, body } = splitCandidateData(candidate, rows);
        const csv = buildCsv(headers, body);
        const filename = fileNameForExport();
        downloadCsvFile(csv, filename);

        safeReply({
          ok: true,
          filename
        });
      } catch (error) {
        safeReply({ ok: false, error: error.message || "Export failed." });
      }
      return false;
    }

    safeReply({ ok: false, error: "Unsupported request type." });
    return false;
  });
})();
