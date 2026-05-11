# Page Data Scraper (Chrome Extension)

Chrome extension (Manifest V3) to scrape table-like data from the active page and export it as CSV.

## Features

- Detects native HTML tables.
- Detects many div-style tables (ARIA grid/table, repeated row/column blocks).
- Lets you pick a dataset directly on the page.
- Auto-refreshes detected candidates when dynamic content changes.
- Shows a preview in the side panel with a parser strategy badge.
- Exports CSV with escaping and spreadsheet formula-injection protection.
- Supports paged export by clicking next controls and combining rows.

## Load in Chrome

1. Open Chrome and go to `chrome://extensions`.
2. Enable Developer mode.
3. Click Load unpacked.
4. Select this project folder.
5. If you want to test saved local pages in `exampledata`, open the extension details page and enable Allow access to file URLs.

## Usage

1. Open a webpage with tabular data.
2. Click the extension icon to open the side panel.
3. Click Scan Page.
4. Optionally click Pick On Page, then click the highlighted table-like area.
5. Click Preview to verify rows.
6. Click Export CSV.

## Paging Export

1. Select your data block.
2. Choose `Next button mode` or `Page number mode`.
3. Set Max pages and Wait per page in ms.
4. For next mode, click Pick Next Button On Page and click the pagination next control.
5. For page number mode, click Pick Page Number On Page and click a numbered pager item.
6. Optionally edit the page item selector manually and adjust the start page.
4. Click Export CSV Across Pages.

If selector is empty, the extension tries to find a next control using common text and ARIA patterns.

## Notes

- Extension cannot run on restricted pages like `chrome://` URLs.
- The toolbar button opens the extension in Chrome's side panel.
- Div-style table detection is heuristic and may include false positives on complex layouts.
- Paged export is optimized for in-page updates (AJAX/SPA). Full hard navigation pagination may interrupt collection on some sites.
