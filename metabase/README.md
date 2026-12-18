# metabase

Management dashboards for the plant: tube and cap matching per work order, QC, finished-goods inventory and aging, pallet tracing. Runs on one Windows PC with no Docker: Metabase's open-source JAR with its own Java runtime, and a separate PostgreSQL 17 on port 55432.

Today the data comes from the ERP's (MIS) daily reports. The next step is pointing the same dashboards at Carbon's database, so they read live production instead of yesterday's spreadsheets.

## How data gets in

1. **Download.** At 09:30 a scheduled task (`register-daily.ps1`, `run-daily.vbs`, `daily.ps1`) runs `mis-daily.cjs`, which signs in to MIS with Playwright and downloads yesterday's 14 reports: tube and cap production, cap counter and packing, jobs, schedule, finished goods, completions, shipments, available stock, pallet scans and cancellations, shipping plan and QC. The MIS login is kept in Windows' encrypted store (DPAPI), never in a file.
2. **Import.** `import_mis.py` reads each Excel file with openpyxl, recognises the report by its layout (`dashboards/layouts.json`), and writes raw rows to `mis_raw` with the source file and row number, so every figure on a dashboard can be traced back to a cell. Re-importing the same file is a no-op.
3. **Model.** SQL views in the `analytics` schema turn the raw rows into things a supervisor asks about:

| File | Views |
|---|---|
| `schema.sql` | Raw and staging tables, `production_shift`, `fg_inventory`, `schedule`, `imports`, `review_needed` |
| `mis_pair.sql` | `pair_progress`, `pair_shifts`: tube vs. cap output per main work order |
| `cap_alert.sql` | `cap_alerts`: orders short on caps, or with caps over-produced |
| `lifecycle.sql` | `order_profile`, `order_events`: one work order from release to shipment |
| `operations.sql` | `pallet_event`, `scan_shift`, `mis_pallet_trace`: pallet scans, cancellations, current location |
| `quality.sql` | `qc_inspection`, `mis_quality_trace`: pass, concession and hold per inspection |
| `assembly.sql` | `order_directory`, `order_daily`, `cap_balance_history`: per-order daily totals and cap balance over time |

4. **Dashboards.** Metabase reads `analytics` through a read-only role. `dashboards/dashboards.csv` lists the dashboards, `dashboards/layout-and-filters.json` their cards, layout and filters.

## The dashboards

- **Overview**: the numbers a supervisor checks every morning (caps short, caps over-made, reject rate, holds, inventory over 6 months, cap yield, short shipments) and a list of today's work orders that need someone's attention.
- **Tube and cap matching**: for each main work order, tube output against every cap part. Cap jobs with `S`, `A`, `B`, `C` or `REDO` suffixes are folded back onto their main order.
- **Quality**: inspection results by day, which products and tube machines the rejects cluster on, every failed inspection.
- **Inventory and cost**: finished-goods aging, cap waste per machine (counter minus good parts), last month's short and over shipments.
- **Look up an order / a pallet**: type a work order, sales order or pallet barcode and see everything that happened to it on one page.

An English copy of every dashboard reads the same cards and translates labels through a lookup table in the database, so the numbers can't drift apart.

## Scripts

| Script | What it does |
|---|---|
| `local.ps1` | Create, start, stop, import into, check and back up the local PostgreSQL |
| `metabase.ps1` | Start, stop, check and back up Metabase and its app database |
| `watch.ps1` | Watch a folder and import any report dropped into it |
| `mis-login.ps1`, `MisWindow.cs` | Save the MIS login, through a small WebView2 sign-in window |
| `db-accounts.ps1` | Copy a database password to the clipboard from the encrypted store |
| `daily-status.ps1` | Which reports came in today and which are missing |
| `01-…` to `21-….cmd` | Double-click launchers for the above |

All passwords (database roles, Metabase admin and encryption keys, MIS login) are generated on first run and kept with Windows DPAPI under the user account. Nothing secret is in these files.
