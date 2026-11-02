# Page Data Scraper (Chrome Extension)

Chrome extension (Manifest V3) to scrape table-like data from the active page and export it as CSV.

## Features

- Detects native HTML tables.
- Detects many div-style tables (ARIA grid/table, repeated row/column blocks).
- Lets you pick a dataset directly on the page.
- Auto-refreshes detected candidates when dynamic content changes.
- Shows a preview in the side panel with a parser strategy badge, and lets you choose which columns to export.
- Exports CSV (comma, semicolon or tab separated) as UTF-8 with BOM, so Excel shows accented characters correctly.
- Protects against spreadsheet formula injection while keeping negative numbers numeric.
- Supports paged export by clicking next/page-number controls and combining rows.

## Permissions and privacy

- The extension only runs on a page after you open it from the toolbar icon (Chrome's `activeTab` permission). Nothing is injected into pages you just browse.
- If you switch to another tab while the side panel is open, click the toolbar icon again on that tab to give access, or use **Allow access on all sites** in the panel (optional, can be revoked on the extension's details page).
- CSV files are generated and downloaded by the extension itself; scraped data never passes through the web page's own scripts.
- Pages protected by the browser (`chrome://`, the Web Store) can't be scraped.

## Load in Chrome

1. Open Chrome and go to `chrome://extensions`.
2. Enable Developer mode.
3. Click Load unpacked.
4. Select this project folder.
5. To scrape local `file://` pages, open the extension details page and enable Allow access to file URLs.

## Usage

1. Open a webpage with tabular data.
2. Click the extension icon to open the side panel. The page is scanned automatically.
3. Optionally click Pick On Page, then click the highlighted table-like area (Esc cancels).
4. Click Preview to verify rows and untick columns you don't want.
5. Choose a CSV separator (use semicolon for Excel with Dutch/European regional settings).
6. Click Export CSV.

## Paging Export

1. Select your data block (and optionally preview it to choose columns).
2. Choose `Next button mode` or `Page number mode`.
3. Set Max pages and Wait per page in ms.
4. For next mode, click Pick Next Button On Page and click the pagination next control.
5. For page number mode, click Pick Page Number On Page and click a numbered pager item. Adjust the page item selector and start page if needed.
6. Click Export CSV Across Pages.

If the next selector is empty, the extension looks for a next control using `rel="next"`, common "Next" words in several languages (e.g. Next, Volgende, Weiter, Suivant), arrow symbols and icon-only buttons (chevron/arrow icons), preferring controls inside a pagination area. "Last page" controls (`»»`, `>>`, "Last") are never used as "Next".

After each page change the extension waits until the table actually shows new rows (up to "Max wait per page"), so slow sites don't need a manual delay.

Collection stops when the max page count is reached, when the Next button is disabled or missing, or when the page content stops changing. The export keeps running on the tab it started on, even if you switch tabs.

## What gets detected

- HTML tables, including merged cells (colspan/rowspan) and title rows above the real header.
- ARIA grids from libraries such as AG Grid and MUI DataGrid, including rows split over pinned columns.
- Repeated items: product cards, search results, div-based tables and similar lists, also on sites with generated class names. Fields are lined up by position, so a missing value leaves an empty cell.

Not detected yet: tables inside iframes or inside web components (shadow DOM), and rows of virtualized grids that are not currently rendered.

## Notes

- Div-style table detection is heuristic and may include false positives on complex layouts.
- Paged export works best with in-page updates (AJAX/SPA). Sites that do a full page load per page may need the optional all-sites access.
