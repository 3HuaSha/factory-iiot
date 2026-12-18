SELECT current_user, current_database(),inet_server_port(), current_setting('transaction_read_only'),
 has_schema_privilege(current_user,'mis_raw','USAGE') AS raw_access,
 has_schema_privilege(current_user,'mis','USAGE') AS detail_access,
 has_schema_privilege(current_user,'analytics','USAGE') AS report_access;
SELECT kind,count(*) AS rows,sum(good_qty) good_qty,sum(meter_qty) known_meter FROM analytics.production_detail
 WHERE business_day BETWEEN '2026-12-01' AND '2026-12-08' GROUP BY kind;
SELECT count(*),sum(good_qty),sum(packed_qty) FROM analytics.cap_comparison WHERE business_day BETWEEN '2026-12-01' AND '2026-12-08';
SELECT count(*),sum(available_qty),sum(available_qty) FILTER(WHERE over_3m),sum(available_qty) FILTER(WHERE over_6m) FROM analytics.fg_inventory;
SELECT count(*),sum(pallets),sum(pieces),bool_and(both_calendar_days_present) FROM analytics.scan_shift WHERE scan_day='2026-12-01';
SELECT inspection_group,count(*) FROM analytics.qc_inspection GROUP BY 1;
SELECT count(*) AS conflicting_days FROM analytics.review_needed;
SELECT count(*) AS analytics_views FROM information_schema.views WHERE table_schema='analytics';
