(() => {
  // Guard against running twice in the same page (e.g. re-injection by the side panel).
  // An instance left behind by a reloaded extension can no longer talk to the runtime,
  // so it is replaced instead of blocking the new one.
  const existing = globalThis.__dscrapeInstance;
  if (existing && existing.isAlive()) {
    return;
  }
  if (existing) {
    try {
      existing.dispose();
    } catch (_) {
    }
  }

  const EXT_NS = "data-scraper";
  const PICKABLE_ATTR = "data-dscrape-candidate-id";
  const PICKABLE_NEXT_ATTR = "data-dscrape-next";
  const PICKABLE_PAGE_ATTR = "data-dscrape-page";
  const STYLE_ID = "dscrape-style";
  const MAX_CANDIDATES = 15;

  let cachedCandidates = [];
  let dynamicObserver = null;
  let dynamicTimer = null;
  let dynamicLastSnapshot = "";

  // Stable ids: the same element keeps the same id across re-scans, so a re-scan
  // between "select" and "export" can't swap tables.
  const candidateIds = new WeakMap();
  let nextCandidateNumber = 1;

  function candidateIdFor(element, prefix) {
    if (!candidateIds.has(element)) {
      candidateIds.set(element, `${prefix}-${nextCandidateNumber++}`);
    }
    return candidateIds.get(element);
  }

  // ---------- Generic helpers ----------

  function isVisible(el) {
    if (!(el instanceof Element)) {
      return false;
    }
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkVisibilityCSS: true })) {
        return false;
      }
    } else {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return true;
    }
    // CSS-grid tables often use `display: contents` rows, which have no box of their own.
    if (window.getComputedStyle(el).display === "contents") {
      return Array.from(el.children).some((child) => isVisible(child));
    }
    return false;
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function cellText(el) {
    // innerText skips display:none helper text (e.g. responsive labels); textContent is the fallback.
    const text = typeof el.innerText === "string" ? el.innerText : el.textContent;
    return cleanText(text);
  }

  function classString(el) {
    return (el.getAttribute && el.getAttribute("class")) || "";
  }

  const STATE_CLASS_RE = /^(is-|has-)?(active|selected|current|disabled|enabled|hover|hovered|focus|focused|open|opened|closed|expanded|collapsed|visible|hidden|first|last|odd|even|checked|loading|loaded|show|in)$/i;

  function looksHashedClass(name) {
    if (/^(css|sc|jsx|emotion|svelte|styled)-/i.test(name)) {
      return true;
    }
    const digits = name.replace(/[^0-9]/g, "").length;
    return digits >= 2 && /[a-z]\d|\d[a-z]/i.test(name);
  }

  // Classes that describe what an element is (not its current state or a build hash).
  function stableClasses(el) {
    return Array.from(el.classList).filter(
      (name) => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(name)
        && !STATE_CLASS_RE.test(name)
        && !looksHashedClass(name)
        && !name.startsWith("dscrape-")
        && name !== EXT_NS
    );
  }

  // Classes used to compare siblings (hashes are fine here: siblings share them).
  function signatureClasses(el) {
    return Array.from(el.classList).filter((name) => !STATE_CLASS_RE.test(name) && !name.startsWith("dscrape-") && name !== EXT_NS).sort();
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

  function safeQueryAll(selector, root = document) {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch (_) {
      return [];
    }
  }

  function safeQuery(selector, root = document) {
    try {
      return root.querySelector(selector);
    } catch (_) {
      return null;
    }
  }

  function classSelector(el) {
    const classes = stableClasses(el).slice(0, 3);
    const tag = el.tagName.toLowerCase();
    return classes.length > 0 ? `${tag}.${classes.map((c) => CSS.escape(c)).join(".")}` : "";
  }

  // A selector that matches exactly this element (or "" if none of the short forms is unique).
  function uniqueSelector(el) {
    const options = [];
    if (el.id && !looksHashedClass(el.id)) {
      options.push(`#${CSS.escape(el.id)}`);
    }
    const testId = el.getAttribute("data-testid");
    if (testId) {
      options.push(`[data-testid="${CSS.escape(testId)}"]`);
    }
    const ariaLabel = el.getAttribute("aria-label") || "";
    if (cleanText(ariaLabel) && ariaLabel.length <= 50) {
      options.push(`${el.tagName.toLowerCase()}[aria-label="${CSS.escape(ariaLabel)}"]`);
    }
    const rel = el.getAttribute("rel");
    if (rel) {
      options.push(`${el.tagName.toLowerCase()}[rel="${CSS.escape(rel)}"]`);
    }
    const cls = classSelector(el);
    if (cls) {
      options.push(cls);
      const container = el.closest(PAGINATION_CONTAINER);
      const containerCls = container ? classSelector(container) : "";
      if (containerCls) {
        options.push(`${containerCls} ${cls}`);
      }
    }
    for (const selector of options) {
      const matches = safeQueryAll(selector);
      if (matches.length === 1 && matches[0] === el) {
        return selector;
      }
    }
    return "";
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

  function isMostlyNumeric(text) {
    return /^[-+]?[\d\s.,%€$£¥:/-]+$/.test(text) && /\d/.test(text);
  }

  // ---------- Native <table> ----------

  function clampSpan(value, max) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : 1;
  }

  // Builds a rectangular grid from a table, honouring colspan and rowspan.
  // Returns [{ cells: string[], isHeader: boolean }].
  function tableGrid(table, maxRows = Infinity) {
    const grid = [];
    const carry = []; // carry[col] = { text, remaining } for rowspans
    for (const tr of Array.from(table.rows)) {
      if (grid.length >= maxRows) {
        break;
      }
      if (!isVisible(tr)) {
        continue;
      }
      const cells = [];
      let col = 0;
      let allHeader = tr.cells.length > 0;
      const fillCarry = () => {
        while (carry[col] && carry[col].remaining > 0) {
          cells[col] = carry[col].text;
          carry[col].remaining -= 1;
          col += 1;
        }
      };
      for (const cell of Array.from(tr.cells)) {
        fillCarry();
        if (cell.tagName !== "TH") {
          allHeader = false;
        }
        const text = cellText(cell);
        const colspan = clampSpan(cell.colSpan, 50);
        const rowspan = clampSpan(cell.rowSpan, 1000);
        for (let k = 0; k < colspan; k += 1) {
          const value = k === 0 ? text : "";
          cells[col] = value;
          carry[col] = rowspan > 1 ? { text: value, remaining: rowspan - 1 } : null;
          col += 1;
        }
      }
      while (col < carry.length) {
        if (carry[col] && carry[col].remaining > 0) {
          cells[col] = carry[col].text;
          carry[col].remaining -= 1;
        }
        col += 1;
      }
      for (let i = 0; i < cells.length; i += 1) {
        if (cells[i] === undefined) {
          cells[i] = "";
        }
      }
      const inThead = tr.parentElement && tr.parentElement.tagName === "THEAD";
      grid.push({ cells, isHeader: inThead || allHeader });
    }
    return grid;
  }

  function nativeData(table, maxRows = Infinity) {
    const grid = tableGrid(table, maxRows);
    // Leading header rows (thead / all-<th>). Use the one with the most filled cells, so a
    // merged title row ("Sales report 2026") loses to the real column names.
    let headerCount = 0;
    while (headerCount < grid.length && grid[headerCount].isHeader) {
      headerCount += 1;
    }
    if (headerCount > 0) {
      const filled = (row) => row.cells.filter((c) => c.length > 0).length;
      let best = grid[0];
      for (const row of grid.slice(0, headerCount)) {
        if (filled(row) >= filled(best)) {
          best = row;
        }
      }
      return {
        headers: best.cells,
        body: grid.slice(headerCount).map((r) => r.cells),
        explicitHeaders: true
      };
    }
    return { headers: [], body: grid.map((r) => r.cells), explicitHeaders: false };
  }

  function detectNativeTables() {
    const candidates = [];
    for (const table of document.querySelectorAll("table")) {
      const role = (table.getAttribute("role") || "").toLowerCase();
      if (role === "presentation" || role === "none" || !isVisible(table)) {
        continue;
      }
      const rowCount = table.rows.length;
      if (rowCount < 2) {
        continue;
      }
      // Width = widest of the first few rows (a merged title row shouldn't disqualify the table).
      let cols = 0;
      for (const tr of Array.from(table.rows).slice(0, 6)) {
        let width = 0;
        for (const cell of Array.from(tr.cells)) {
          width += clampSpan(cell.colSpan, 50);
        }
        cols = Math.max(cols, width);
      }
      if (cols < 2) {
        continue;
      }
      // Old-style layout tables wrap other tables and hold few rows themselves.
      if (table.querySelector("table") && rowCount <= 3) {
        continue;
      }
      candidates.push({
        id: candidateIdFor(table, "table"),
        type: "native",
        strategy: "native",
        rows: rowCount,
        cols,
        selector: cssPath(table),
        element: table
      });
    }
    return candidates;
  }

  // ---------- ARIA grids (role=table / grid / treegrid) ----------

  const ARIA_CONTAINER = '[role="table"],[role="grid"],[role="treegrid"]';
  const ARIA_CELL = '[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]';

  function ariaRowsOf(container) {
    return safeQueryAll('[role="row"]', container).filter(
      (row) => row.closest(ARIA_CONTAINER) === container && isVisible(row)
    );
  }

  function ariaCellsOf(row) {
    return safeQueryAll(ARIA_CELL, row).filter((cell) => cell.closest('[role="row"]') === row && isVisible(cell));
  }

  function ariaCellText(cell) {
    if (cell.getAttribute("role") === "columnheader") {
      const label = cleanText(cell.getAttribute("aria-label") || "");
      const text = cellText(cell);
      return text || label;
    }
    return cellText(cell);
  }

  // Libraries such as AG Grid split one logical row over several row elements
  // (pinned columns). Rows sharing aria-rowindex are merged; cells are placed by aria-colindex.
  function ariaData(container) {
    const groups = new Map();
    ariaRowsOf(container).forEach((row, idx) => {
      const key = row.getAttribute("aria-rowindex") || `dom-${idx}`;
      if (!groups.has(key)) {
        groups.set(key, { key, order: idx, cells: [] });
      }
      groups.get(key).cells.push(...ariaCellsOf(row));
    });

    const headerRows = [];
    const dataRows = [];
    for (const group of groups.values()) {
      if (group.cells.length === 0) {
        continue;
      }
      const hasColIndex = group.cells.every((c) => c.hasAttribute("aria-colindex"));
      let values;
      if (hasColIndex) {
        values = [];
        for (const cell of group.cells) {
          values[Number(cell.getAttribute("aria-colindex")) - 1] = ariaCellText(cell);
        }
        values = Array.from(values, (v) => v ?? "");
      } else {
        const ordered = group.cells.length > 1 && new Set(group.cells.map((c) => c.closest('[role="row"]'))).size > 1
          ? group.cells.slice().sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
          : group.cells;
        values = ordered.map(ariaCellText);
      }
      const isHeader = group.cells.every((c) => c.getAttribute("role") === "columnheader");
      const rowIndex = Number(group.key);
      const entry = { values, sortKey: Number.isFinite(rowIndex) ? rowIndex : group.order };
      (isHeader ? headerRows : dataRows).push(entry);
    }

    dataRows.sort((a, b) => a.sortKey - b.sortKey);
    const header = headerRows.reduce((best, row) => (!best || row.values.length >= best.values.length ? row : best), null);
    return {
      headers: header ? header.values : [],
      body: dataRows.map((r) => r.values),
      explicitHeaders: Boolean(header)
    };
  }

  function detectAriaTables() {
    const out = [];
    for (const container of document.querySelectorAll(ARIA_CONTAINER)) {
      if (container.tagName === "TABLE" || !isVisible(container)) {
        continue;
      }
      const data = ariaData(container);
      const cols = Math.max(data.headers.length, ...data.body.map((r) => r.length), 0);
      if (data.body.length < 1 || cols < 2) {
        continue;
      }
      out.push({
        id: candidateIdFor(container, "grid"),
        type: "div",
        strategy: "aria-rows",
        rows: data.body.length,
        cols,
        headers: data.headers,
        selector: cssPath(container),
        element: container
      });
    }
    return out;
  }

  // ---------- Repeated structures (card lists, div tables, CSS grids) ----------

  const SKIP_CONTAINER_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "SELECT", "OPTION", "TABLE", "THEAD",
    "TBODY", "TFOOT", "TR", "HEAD", "IFRAME", "CANVAS", "PICTURE", "VIDEO", "AUDIO", "MAP"
  ]);
  const NON_DATA_AREA = 'nav, [role="navigation"], [role="menu"], [role="menubar"], [role="tablist"], [role="toolbar"], [role="listbox"]';

  function childSignature(el) {
    return `${el.tagName}|${signatureClasses(el).join(".")}`;
  }

  // A "field" is the nearest element that holds text directly; its full text is one value.
  function collectFields(root, maxFields = 40) {
    const fields = [];
    const walk = (node, path) => {
      const counts = new Map();
      for (const child of Array.from(node.children)) {
        if (fields.length >= maxFields) {
          return;
        }
        if (SKIP_CONTAINER_TAGS.has(child.tagName) && child.tagName !== "TABLE") {
          continue;
        }
        const seg = `${child.tagName.toLowerCase()}${stableClasses(child)[0] ? `.${stableClasses(child)[0]}` : ""}`;
        const n = counts.get(seg) || 0;
        counts.set(seg, n + 1);
        const childPath = `${path}/${seg}:${n}`;
        const hasOwnText = Array.from(child.childNodes).some(
          (c) => c.nodeType === Node.TEXT_NODE && c.textContent.trim().length > 0
        );
        if (hasOwnText || child.tagName === "TABLE") {
          if (!isVisible(child)) {
            continue;
          }
          const text = cellText(child);
          if (text) {
            fields.push({ key: childPath, text, el: child });
          }
        } else {
          walk(child, childPath);
        }
      }
    };
    walk(root, "");
    return fields;
  }

  function humanize(name) {
    const last = String(name).split(/__|--/).pop();
    const words = last.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
  }

  function fieldName(el) {
    for (const attr of ["itemprop", "data-label", "data-title", "data-field", "data-col", "aria-label", "name"]) {
      const value = cleanText(el.getAttribute(attr) || "");
      if (value && value.length <= 30) {
        return humanize(value) || value;
      }
    }
    const cls = stableClasses(el).find((c) => !/^(text|font|flex|grid|col|row|p|m|px|py|mx|my|w|h)(-|$)/i.test(c));
    if (cls) {
      return humanize(cls);
    }
    if (/^H[1-6]$/.test(el.tagName)) {
      return "Title";
    }
    if (el.tagName === "TIME") {
      return "Date";
    }
    return "";
  }

  // The page's own footer (link columns, contact info) is never the data people want.
  function inPageFooter(el) {
    if (el.closest('[role="contentinfo"]')) {
      return true;
    }
    const footer = el.closest("footer");
    return Boolean(footer && !footer.parentElement?.closest("article, li, [class*='card' i]"));
  }

  function repeatedRows(container) {
    const children = Array.from(container.children).filter((c) => !SKIP_CONTAINER_TAGS.has(c.tagName));
    if (children.length < 3) {
      return null;
    }
    const bySig = new Map();
    for (const child of children) {
      const sig = childSignature(child);
      bySig.set(sig, (bySig.get(sig) || 0) + 1);
    }
    let bestSig = null;
    let bestCount = 0;
    for (const [sig, count] of bySig) {
      if (count > bestCount) {
        bestSig = sig;
        bestCount = count;
      }
    }
    if (bestCount < 3 || bestCount < children.length * 0.5) {
      return null;
    }
    const rows = children.filter((c) => childSignature(c) === bestSig && isVisible(c));
    return rows.length >= 3 ? rows : null;
  }

  // Aligns fields across rows by their structural position, so missing fields leave gaps.
  function repeatedData(container, maxRows = Infinity) {
    const rows = repeatedRows(container) || [];
    const columns = []; // { key, name }
    const keyIndex = new Map();
    const body = [];

    for (const row of rows.slice(0, maxRows)) {
      const fields = collectFields(row);
      const values = [];
      let insertAt = 0;
      for (const field of fields) {
        let idx = keyIndex.get(field.key);
        if (idx === undefined) {
          idx = Math.min(insertAt, columns.length);
          columns.splice(idx, 0, { key: field.key, name: fieldName(field.el) });
          keyIndex.clear();
          columns.forEach((col, i) => keyIndex.set(col.key, i));
          for (const prev of body) {
            prev.splice(idx, 0, "");
          }
          values.splice(idx, 0, undefined);
        }
        values[idx] = values[idx] ? `${values[idx]} ${field.text}` : field.text;
        insertAt = idx + 1;
      }
      body.push(Array.from({ length: columns.length }, (_, i) => values[i] ?? ""));
    }
    for (const row of body) {
      while (row.length < columns.length) {
        row.push("");
      }
    }

    // A header row is a differently-styled sibling right before the first row,
    // with one short, non-numeric label per column.
    let headers = [];
    const headerRow = rows[0] ? rows[0].previousElementSibling : null;
    if (headerRow && childSignature(headerRow) !== childSignature(rows[0])) {
      const labels = collectFields(headerRow).map((f) => f.text);
      if (
        labels.length === columns.length
        && labels.every((t) => t.length > 0 && t.length <= 40 && !isMostlyNumeric(t))
      ) {
        headers = labels;
      }
    }
    if (headers.length === 0) {
      const used = new Map();
      headers = columns.map((col, i) => {
        let name = col.name || `Column ${i + 1}`;
        const n = (used.get(name) || 0) + 1;
        used.set(name, n);
        if (n > 1) {
          name = `${name} ${n}`;
        }
        return name;
      });
    }

    return { headers, body, explicitHeaders: true };
  }

  function detectRepeated() {
    const out = [];
    if (!document.body) {
      return out;
    }
    for (const container of document.body.querySelectorAll("*")) {
      if (SKIP_CONTAINER_TAGS.has(container.tagName) || container.children.length < 3) {
        continue;
      }
      if (container.closest(`table, ${ARIA_CONTAINER}, ${NON_DATA_AREA}`) || inPageFooter(container)) {
        continue;
      }
      const rows = repeatedRows(container);
      if (!rows) {
        continue;
      }
      // Rows must carry at least two separate values on average.
      const sample = rows.slice(0, 5);
      const fieldCounts = sample.map((row) => collectFields(row, 12).length);
      const avgFields = fieldCounts.reduce((a, b) => a + b, 0) / sample.length;
      if (avgFields < 2) {
        continue;
      }
      if (!isVisible(container)) {
        continue;
      }
      out.push({
        id: candidateIdFor(container, "list"),
        type: "div",
        strategy: "repeated",
        rows: rows.length,
        cols: Math.max(...fieldCounts),
        selector: cssPath(container),
        element: container
      });
    }
    return out;
  }

  // ---------- Candidates ----------

  function candidateScore(c) {
    const weight = c.strategy === "native" ? 1.5 : c.strategy === "aria-rows" ? 1.4 : 1;
    return c.rows * Math.min(c.cols, 12) * weight;
  }

  // Drops list candidates that are really a piece of a bigger candidate
  // (e.g. the cells inside one row).
  function pruneNested(candidates) {
    return candidates.filter((c) => {
      if (c.strategy !== "repeated") {
        return true;
      }
      return !candidates.some((other) => (
        other !== c
        && other.element.contains(c.element)
        && (other.strategy !== "repeated" || other.rows >= c.rows)
      ));
    });
  }

  function extractData(candidate) {
    const element = candidate?.element;
    if (!element || !element.isConnected) {
      return { headers: [], body: [] };
    }
    let data;
    if (candidate.strategy === "native") {
      data = nativeData(element);
    } else if (candidate.strategy === "aria-rows") {
      data = ariaData(element);
    } else {
      data = repeatedData(element);
    }
    const body = normalizeRows(data.body);
    const split = data.explicitHeaders ? { headers: data.headers, body } : splitHeaders(body);
    return pruneControlColumns(split.headers, split.body);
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

  // Used when the markup doesn't say which row is the header.
  function splitHeaders(rows) {
    if (rows.length === 0) {
      return { headers: [], body: [] };
    }
    const first = rows[0];
    const second = rows[1];
    const looksLikeHeader = first.every((c) => c.length > 0 && c.length <= 60 && !isMostlyNumeric(c))
      && (!second || second.some((c, i) => isMostlyNumeric(c) || c !== first[i]));
    if (!looksLikeHeader) {
      return { headers: first.map((_, idx) => `Column ${idx + 1}`), body: rows };
    }
    return { headers: first, body: rows.slice(1) };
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
      if (bodyHasValue || (headerValue.length > 0 && body.length === 0)) {
        keepIndexes.push(idx);
      }
    }
    return {
      headers: keepIndexes.map((idx) => headers[idx] || `Column ${idx + 1}`),
      body: body.map((row) => keepIndexes.map((idx) => row[idx] || ""))
    };
  }

  function previewHeaders(item) {
    try {
      if (item.strategy === "native") {
        const data = nativeData(item.element, 3);
        const split = data.explicitHeaders ? data : splitHeaders(normalizeRows(data.body));
        return split.headers.filter(Boolean).slice(0, 5);
      }
      if (item.strategy === "aria-rows") {
        return (item.headers || []).filter(Boolean).slice(0, 5);
      }
      return repeatedData(item.element, 3).headers.slice(0, 5);
    } catch (_) {
      return [];
    }
  }

  function toPublicCandidate(item) {
    return {
      id: item.id,
      type: item.type,
      label: item.label,
      rows: item.rows,
      cols: item.cols,
      strategy: item.strategy,
      selector: item.selector,
      headers: previewHeaders(item)
    };
  }

  function scanCandidates() {
    const all = dedupeByElement([...detectNativeTables(), ...detectAriaTables(), ...detectRepeated()]);
    const ranked = pruneNested(all)
      .sort((a, b) => candidateScore(b) - candidateScore(a))
      .slice(0, MAX_CANDIDATES);
    ranked.forEach((item, i) => {
      item.label = item.strategy === "native" ? `Table ${i + 1}` : `Data block ${i + 1}`;
    });
    cachedCandidates = ranked;
    return ranked.map((item) => toPublicCandidate(item));
  }

  function ensureCandidates() {
    if (cachedCandidates.length === 0 || cachedCandidates.some((c) => !c.element.isConnected)) {
      scanCandidates();
    }
    return cachedCandidates;
  }

  function findCandidateById(id) {
    return ensureCandidates().find((candidate) => candidate.id === id) || null;
  }

  function headerOverlap(a, b) {
    const setA = new Set((a || []).map((h) => h.toLowerCase()));
    const setB = new Set((b || []).map((h) => h.toLowerCase()));
    if (setA.size === 0 || setB.size === 0) {
      return 0;
    }
    let shared = 0;
    for (const h of setA) {
      if (setB.has(h)) {
        shared += 1;
      }
    }
    return shared / Math.max(setA.size, setB.size);
  }

  // Finds the selected table again after the page changed. Returns null rather than
  // guessing, so a paged export never silently switches to a different table.
  function findBestCandidateMatch(template) {
    const current = ensureCandidates();
    if (current.length === 0) {
      return null;
    }
    const byId = template.id && current.find((c) => c.id === template.id);
    if (byId) {
      return byId;
    }
    const sameKind = current.filter((c) => c.type === template.type && (c.strategy || "") === (template.strategy || ""));
    const bySelector = sameKind.find((c) => c.selector && c.selector === template.selector);
    if (bySelector) {
      return bySelector;
    }
    let best = null;
    let bestScore = 0;
    for (const c of sameKind) {
      const overlap = headerOverlap(previewHeaders(c), template.headers);
      const score = overlap + (c.cols === template.cols ? 0.3 : 0);
      if (score > bestScore) {
        best = c;
        bestScore = score;
      }
    }
    if (best && bestScore >= 0.5) {
      return best;
    }
    return sameKind.length === 1 ? sameKind[0] : null;
  }

  // ---------- Pagination ----------

  const PAGINATION_CONTAINER = [
    "nav", '[role="navigation"]', ".pagination", ".pager", '[class*="paginat" i]', '[class*="pager" i]',
    '[aria-label*="pagination" i]', '[aria-label*="pages" i]', '[data-testid*="paginat" i]'
  ].join(",");

  const NEXT_WORDS = [
    "next", "next page", "volgende", "volgende pagina", "weiter", "nächste", "nächste seite",
    "suivant", "page suivante", "siguiente", "successivo", "successiva", "próximo", "próxima",
    "seguinte", "następna", "nästa", "neste", "næste", "seuraava", "dalej", "more results"
  ];
  const LAST_WORDS = ["last", "last page", "laatste", "laatste pagina", "letzte", "dernière", "último", "ultima"];
  const NEXT_LABEL_RE = new RegExp(`(^|\\s|\\b)(${NEXT_WORDS.join("|")})(\\s|\\b|$)`, "i");
  const LAST_LABEL_RE = new RegExp(`(^|\\s|\\b)(${LAST_WORDS.join("|")})(\\s|\\b|$)`, "i");
  const NOT_PAGINATION_RE = /\b(article|post|story|video|chapter|episode|slide|image|photo|song|track|artikel|bericht|month|week|year|maand)\b/i;
  const NEXT_CLASS_RE = /(^|[-_\s])next([-_\s]|$)|pagination-next|page-next|arrow-right|chevron-right|angle-right|caret-right|icon-next|arrow_forward|navigate_next|keyboard_arrow_right/i;

  function interactiveTarget(el) {
    return el.closest("a,button,[role='button'],[role='link']")
      || el.querySelector("a,button,[role='button'],[role='link']")
      || el;
  }

  function isDisabledPaginationControl(el) {
    let node = el;
    for (let depth = 0; node && depth < 3; depth += 1) {
      if (
        node.getAttribute("aria-disabled") === "true"
        || node.hasAttribute("disabled")
        || /(^|[-_\s])(disabled|is-disabled)([-_\s]|$)|pagination-disable/i.test(classString(node))
      ) {
        return true;
      }
      if (node.matches(PAGINATION_CONTAINER)) {
        break;
      }
      node = node.parentElement;
    }
    return window.getComputedStyle(el).pointerEvents === "none";
  }

  function paginationControlCandidates() {
    const selector = [
      "a", "button", "[role='button']", "[role='link']", "[rel~='next']",
      `:is(${PAGINATION_CONTAINER}) li`, "[class*='next' i]", "[aria-label]", "[title]"
    ].join(",");
    const seen = new Set();
    const out = [];
    for (const el of safeQueryAll(selector)) {
      if (el.closest("head")) {
        continue;
      }
      const target = interactiveTarget(el);
      if (!seen.has(target)) {
        seen.add(target);
        out.push(target);
      }
    }
    return out;
  }

  function nextScore(el) {
    const text = cleanText(el.textContent).toLowerCase();
    if (text.length > 25) {
      return -1;
    }
    const label = cleanText(el.getAttribute("aria-label") || el.getAttribute("title") || "").toLowerCase();
    if (NOT_PAGINATION_RE.test(label) || NOT_PAGINATION_RE.test(text)) {
      return -1;
    }
    // Never mistake "Last page" (», >>, ⏭) for "Next".
    if (LAST_LABEL_RE.test(label) || LAST_LABEL_RE.test(text) || /^(»\s*»|>>|⏭|≫|>\|)$/.test(text)) {
      return -1;
    }

    let score = 0;
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    if (rel.split(/\s+/).includes("next")) {
      score = Math.max(score, 100);
    }
    const textWithoutSymbols = cleanText(text.replace(/[›»>→▶❯]/g, " "));
    if (textWithoutSymbols && NEXT_WORDS.includes(textWithoutSymbols)) {
      score = Math.max(score, 70);
    } else if (/^[›>→▶❯]$/.test(text)) {
      score = Math.max(score, 60);
    } else if (text === "»") {
      score = Math.max(score, 45);
    }
    if (label && label.length <= 40 && NEXT_LABEL_RE.test(label)) {
      score = Math.max(score, 65);
    }
    const ownHints = `${classString(el)} ${el.id || ""} ${el.getAttribute("data-testid") || ""}`;
    if (NEXT_CLASS_RE.test(ownHints)) {
      score = Math.max(score, 50);
    }
    if (score === 0 && text.length <= 2) {
      // Icon-only buttons: look at the icon's class or ligature text.
      const icon = el.querySelector("svg, i, span, img, use");
      const iconHints = icon
        ? `${classString(icon)} ${icon.getAttribute("data-icon") || ""} ${icon.getAttribute("href") || ""} ${icon.getAttribute("alt") || ""} ${icon.getAttribute("data-testid") || ""}`
        : "";
      if (NEXT_CLASS_RE.test(iconHints)) {
        score = 45;
      }
    }
    if (score > 0 && el.closest(PAGINATION_CONTAINER)) {
      score += 30;
    }
    return score;
  }

  function autoNextControl({ includeDisabled = false } = {}) {
    let best = null;
    let bestScore = 39;
    for (const el of paginationControlCandidates()) {
      if (!isVisible(el)) {
        continue;
      }
      const score = nextScore(el);
      if (score <= bestScore) {
        continue;
      }
      if (!includeDisabled && isDisabledPaginationControl(el)) {
        continue;
      }
      best = el;
      bestScore = score;
    }
    return best;
  }

  function clickPaginationElement(control) {
    if (!(control instanceof Element)) {
      return;
    }
    const target = interactiveTarget(control);
    if (target instanceof HTMLElement) {
      target.click();
    }
  }

  const PAGE_ITEM_TAGS = "a, button, [role='button'], [role='link'], li, span";
  const CURRENT_PAGE_SELECTOR = "[aria-current='page'], [aria-current='true'], [aria-selected='true'], .active, .selected, .current, .is-active, .is-current";

  function numberOf(el) {
    const text = cleanText(el.textContent);
    return /^\d{1,5}$/.test(text) ? Number(text) : null;
  }

  // Keeps the innermost element for each page number (an <a> rather than its <li>).
  function innermostOnly(elements) {
    const set = new Set(elements);
    return elements.filter((el) => !elements.some((other) => other !== el && el.contains(other) && set.has(other)));
  }

  function paginationPageCandidates(pageSelector) {
    let elements;
    if (pageSelector) {
      elements = safeQueryAll(pageSelector).flatMap((el) => [el, ...safeQueryAll(PAGE_ITEM_TAGS, el)]);
    } else {
      elements = safeQueryAll(`:is(${PAGINATION_CONTAINER}) :is(${PAGE_ITEM_TAGS}), :is(${PAGINATION_CONTAINER})`);
      if (!elements.some((el) => numberOf(el) !== null)) {
        // No recognisable pager: look for clusters of number-only links/buttons.
        elements = safeQueryAll(PAGE_ITEM_TAGS).filter((el) => {
          if (numberOf(el) === null) {
            return false;
          }
          const scope = el.parentElement?.parentElement || el.parentElement;
          return scope ? safeQueryAll(PAGE_ITEM_TAGS, scope).filter((o) => numberOf(o) !== null).length >= 3 : false;
        });
      }
    }
    const numbered = elements.filter((el) => numberOf(el) !== null && isVisible(el));
    return innermostOnly(Array.from(new Set(numbered)));
  }

  function currentPageNumber(pageSelector) {
    for (const el of paginationPageCandidates(pageSelector)) {
      if (el.matches(CURRENT_PAGE_SELECTOR) || el.closest(`li:is(${CURRENT_PAGE_SELECTOR})`)) {
        return numberOf(el);
      }
    }
    return null;
  }

  function pageNumberControl(pageNumber, pageSelector) {
    return paginationPageCandidates(pageSelector).find(
      (el) => numberOf(el) === pageNumber && !isDisabledPaginationControl(el)
    ) || null;
  }

  // A selector that matches all page-number items, not just the one that was clicked.
  function pageItemSelector(el) {
    const target = interactiveTarget(el);
    const own = classSelector(target) || target.tagName.toLowerCase();
    const container = target.closest(PAGINATION_CONTAINER) || target.parentElement?.parentElement;
    const containerSel = container ? (uniqueSelector(container) || classSelector(container)) : "";
    for (const selector of [containerSel ? `${containerSel} ${own}` : "", own]) {
      if (selector && paginationPageCandidates(selector).length >= 2) {
        return selector;
      }
    }
    return "";
  }

  function nextButtonSelector(el) {
    const target = interactiveTarget(el);
    // Auto-detection already finds this button: keep the field empty so it adapts per page.
    if (autoNextControl({ includeDisabled: true }) === target) {
      return "";
    }
    return uniqueSelector(target) || cssPath(target);
  }

  function collectCandidatePage(template) {
    scanCandidates();
    const currentCandidate = findBestCandidateMatch(template || {});
    if (!currentCandidate) {
      throw new Error("Candidate not found on current page.");
    }
    const split = extractData(currentCandidate);
    return {
      ok: true,
      headers: split.headers,
      rows: split.body,
      host: window.location.hostname,
      strategy: currentCandidate.strategy || "native",
      candidateType: currentCandidate.type
    };
  }

  function advancePagination(pageMode, nextSelector, pageSelector, targetPageNumber, autoStop) {
    if (pageMode === "page-number") {
      // Prefer "current page + 1" from the page itself; fall back to our own count.
      const current = currentPageNumber(pageSelector || "");
      const target = current ? current + 1 : Math.max(1, Number(targetPageNumber || 1));
      const control = pageNumberControl(target, pageSelector || "");
      if (!control) {
        return { ok: true, moved: false };
      }
      clickPaginationElement(control);
      return { ok: true, moved: true, page: target };
    }

    let control = null;
    if (nextSelector) {
      control = safeQuery(nextSelector);
      if (control && !isVisible(control)) {
        control = null;
      }
    }
    if (!control) {
      control = autoNextControl({ includeDisabled: true });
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

    // Our own highlight / pick classes must not trigger a re-scan.
    const isOwnMutation = (m) => m.type === "attributes"
      && m.attributeName === "class"
      && (String(m.oldValue || "").includes("dscrape-") || classString(m.target).includes("dscrape-"));

    dynamicObserver = new MutationObserver((mutations) => {
      if (mutations.every(isOwnMutation)) {
        return;
      }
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
      }, 600);
    });

    dynamicObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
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
      .dscrape-focus {
        outline: 3px solid #0d9488 !important;
        outline-offset: 3px !important;
        border-radius: 4px;
        box-shadow: 0 0 0 9px rgba(13, 148, 136, 0.18) !important;
        transition: outline-color 150ms ease, box-shadow 150ms ease;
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
    const unique = [];
    const seen = new Set();
    for (const control of paginationControlCandidates()) {
      if (!isVisible(control) || seen.has(control) || isDisabledPaginationControl(control)) {
        continue;
      }
      seen.add(control);
      unique.push(control);
    }
    return unique;
  }

  function pagePickCandidates() {
    return Array.from(new Set(paginationPageCandidates("")));
  }

  // Only one pick session at a time. cancelActivePick() removes the page listeners and
  // highlights; it runs on Esc, timeout, a new pick, or when the side panel disconnects.
  const PICK_TIMEOUT_MS = 60000;
  let cancelActivePick = null;

  function runPickMode({ elements, className, markerAttr, markerValue, onPick, canceledResult }) {
    if (cancelActivePick) {
      cancelActivePick();
    }

    ensurePickStyles();
    clearPickDecorations();

    for (const el of elements) {
      el.classList.add(className, EXT_NS);
      el.setAttribute(markerAttr, markerValue(el));
    }

    return new Promise((resolve) => {
      let timer = null;

      const finish = (result) => {
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("keydown", onKey, true);
        clearTimeout(timer);
        clearPickDecorations();
        if (cancelActivePick === cancel) {
          cancelActivePick = null;
        }
        resolve(result);
      };

      const cancel = () => finish(canceledResult);

      const onClick = (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const hit = target.closest(`[${markerAttr}]`);
        if (!hit) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const result = onPick(hit);
        finish(result);
      };

      const onKey = (event) => {
        if (event.key === "Escape") {
          cancel();
        }
      };

      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKey, true);
      timer = setTimeout(cancel, PICK_TIMEOUT_MS);
      cancelActivePick = cancel;
    });
  }

  function startPickMode() {
    const available = ensureCandidates();
    if (available.length === 0) {
      return Promise.resolve({ ok: false, error: "No candidate blocks available." });
    }
    const idByElement = new Map(available.map((c) => [c.element, c.id]));
    return runPickMode({
      elements: available.map((c) => c.element),
      className: "dscrape-candidate",
      markerAttr: PICKABLE_ATTR,
      markerValue: (el) => idByElement.get(el),
      onPick: (hit) => ({ ok: true, selectedId: hit.getAttribute(PICKABLE_ATTR) }),
      canceledResult: { ok: true, selectedId: null }
    });
  }

  function startPickNextMode() {
    const controls = nextPickCandidates();
    if (controls.length === 0) {
      return Promise.resolve({ ok: false, error: "No visible next-like controls found." });
    }
    return runPickMode({
      elements: controls,
      className: "dscrape-next-target",
      markerAttr: PICKABLE_NEXT_ATTR,
      markerValue: () => "1",
      onPick: (hit) => ({ ok: true, selector: nextButtonSelector(hit) }),
      canceledResult: { ok: true, selector: null }
    });
  }

  function startPickPageMode() {
    const controls = pagePickCandidates();
    if (controls.length === 0) {
      return Promise.resolve({ ok: false, error: "No visible numbered page items found." });
    }
    return runPickMode({
      elements: controls,
      className: "dscrape-page-target",
      markerAttr: PICKABLE_PAGE_ATTR,
      markerValue: () => "1",
      onPick: (hit) => {
        return {
          ok: true,
          selector: pageItemSelector(hit),
          pageNumber: numberOf(hit)
        };
      },
      canceledResult: { ok: true, selector: null, pageNumber: null }
    });
  }

  // Outline a detected block so the user can see which table a list entry refers to.
  const FOCUS_CLASS = "dscrape-focus";
  let focusTimer = null;

  function clearHighlight() {
    clearTimeout(focusTimer);
    focusTimer = null;
    for (const el of document.querySelectorAll(`.${FOCUS_CLASS}`)) {
      el.classList.remove(FOCUS_CLASS);
    }
  }

  function highlightCandidate(candidateId, scroll, flashMs) {
    clearHighlight();
    const candidate = findCandidateById(candidateId);
    if (!candidate) {
      return { ok: false, error: "Candidate not found." };
    }
    ensurePickStyles();
    candidate.element.classList.add(FOCUS_CLASS);
    if (scroll) {
      candidate.element.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    if (flashMs > 0) {
      focusTimer = setTimeout(clearHighlight, flashMs);
    }
    return { ok: true };
  }

  function cleanupAll() {
    if (cancelActivePick) {
      cancelActivePick();
    }
    clearHighlight();
    stopDynamicWatch();
  }

  // The side panel keeps a port open while it is showing this tab. When the panel closes
  // or switches tabs, the port disconnects and we drop pick mode and the DOM observer.
  function onConnect(port) {
    if (port.name !== "dscrape-session") {
      return;
    }
    port.onDisconnect.addListener(cleanupAll);
  }

  function runAsync(promise, safeReply, fallbackError) {
    promise
      .then((result) => safeReply(result))
      .catch((error) => safeReply({ ok: false, error: error.message || fallbackError }));
    return true;
  }

  function onMessage(message, _sender, sendResponse) {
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

    try {
      switch (message.type) {
        case "ping":
          safeReply({ ok: true });
          return false;

        case "scanCandidates":
          safeReply({ ok: true, candidates: scanCandidates() });
          return false;

        case "highlightCandidate":
          safeReply(highlightCandidate(
            message.candidateId,
            Boolean(message.scroll),
            Math.max(0, Number(message.flashMs || 0))
          ));
          return false;

        case "clearHighlight":
          clearHighlight();
          safeReply({ ok: true });
          return false;

        case "startPickMode":
          return runAsync(startPickMode(), safeReply, "Failed to start pick mode.");

        case "startPickNextMode":
          return runAsync(startPickNextMode(), safeReply, "Failed to start next-button pick mode.");

        case "startPickPageMode":
          return runAsync(startPickPageMode(), safeReply, "Failed to start page-number pick mode.");

        case "cancelPickMode":
          if (cancelActivePick) {
            cancelActivePick();
          }
          safeReply({ ok: true });
          return false;

        case "previewCandidate":
        case "extractCandidate": {
          const candidate = findCandidateById(message.candidateId);
          if (!candidate) {
            safeReply({ ok: false, error: "Candidate not found. Scan the page again." });
            return false;
          }
          const { headers, body } = extractData(candidate);
          const maxRows = message.type === "previewCandidate"
            ? Math.max(1, Number(message.maxRows || 20))
            : body.length;
          const rows = body.slice(0, maxRows);
          safeReply({
            ok: true,
            headers,
            rows,
            totalRows: body.length,
            truncated: body.length > rows.length,
            host: window.location.hostname,
            strategy: candidate.strategy || "native-table",
            candidateType: candidate.type
          });
          return false;
        }

        case "collectCandidatePage":
          safeReply(collectCandidatePage(message.candidateTemplate));
          return false;

        case "advancePagination":
          safeReply(
            advancePagination(
              cleanText(message.pageMode || "next"),
              cleanText(message.nextSelector || ""),
              cleanText(message.pageSelector || ""),
              Math.max(1, Number(message.targetPageNumber || 1)),
              Boolean(message.autoStop)
            )
          );
          return false;

        case "startDynamicWatch":
          safeReply(startDynamicWatch());
          return false;

        case "stopDynamicWatch":
          stopDynamicWatch();
          safeReply({ ok: true });
          return false;

        default:
          safeReply({ ok: false, error: "Unsupported request type." });
          return false;
      }
    } catch (error) {
      safeReply({ ok: false, error: error.message || "Request failed." });
      return false;
    }
  }

  chrome.runtime.onMessage.addListener(onMessage);
  chrome.runtime.onConnect.addListener(onConnect);

  globalThis.__dscrapeInstance = {
    isAlive: () => {
      try {
        return Boolean(chrome.runtime?.id);
      } catch (_) {
        return false;
      }
    },
    dispose: () => {
      cleanupAll();
      try {
        chrome.runtime.onMessage.removeListener(onMessage);
        chrome.runtime.onConnect.removeListener(onConnect);
      } catch (_) {
      }
    }
  };
})();
