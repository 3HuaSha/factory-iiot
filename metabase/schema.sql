-- Local only. The login and dedicated cluster are provisioned by local.ps1.
BEGIN;
SET LOCAL client_min_messages=warning;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE SCHEMA IF NOT EXISTS mis_raw;
CREATE SCHEMA IF NOT EXISTS mis;
CREATE SCHEMA IF NOT EXISTS analytics;
REVOKE ALL ON SCHEMA public,mis_raw,mis,analytics FROM PUBLIC;
REVOKE ALL ON DATABASE vhcmis FROM PUBLIC;
GRANT CONNECT ON DATABASE vhcmis TO mis_reader;
GRANT USAGE ON SCHEMA analytics TO mis_reader;
ALTER ROLE mis_reader IN DATABASE vhcmis SET default_transaction_read_only=on;
ALTER ROLE mis_reader IN DATABASE vhcmis SET search_path=analytics,pg_catalog;
CREATE TABLE IF NOT EXISTS mis_raw.batch(
 id text PRIMARY KEY,kind text NOT NULL,product text NOT NULL,period_start date NOT NULL,period_end date NOT NULL,
 observed timestamp NOT NULL,loaded_at timestamptz NOT NULL DEFAULT now(),detail integer NOT NULL,controls integer NOT NULL,
 age_rows integer NOT NULL,layout_rows integer NOT NULL,checks jsonb NOT NULL,CHECK(period_start<=period_end));
CREATE TABLE IF NOT EXISTS mis_raw.source_file(
 file_sha text NOT NULL,filename text NOT NULL,observed timestamp NOT NULL,bid text NOT NULL REFERENCES mis_raw.batch,
 PRIMARY KEY(file_sha,observed,filename));
CREATE TABLE IF NOT EXISTS mis_raw.source_row(
 bid text NOT NULL REFERENCES mis_raw.batch, tab text NOT NULL, rn int NOT NULL, row_role text NOT NULL CHECK(row_role IN ('layout','control','age','detail')),
 raw jsonb NOT NULL,PRIMARY KEY(bid,tab,rn));
CREATE TABLE IF NOT EXISTS mis.detail(
 bid text NOT NULL,tab text NOT NULL,rn int NOT NULL,kind text NOT NULL,product text NOT NULL,
 business_day date,release_no text,machine text,mold text,shift_no text,qty bigint,meter_qty bigint,
 barcode text,customer text,status text,diameter text,attrs jsonb NOT NULL,
 PRIMARY KEY(bid,tab,rn), FOREIGN KEY(bid,tab,rn) REFERENCES mis_raw.source_row);
CREATE INDEX IF NOT EXISTS mis_release_idx ON mis.detail(release_no);
CREATE INDEX IF NOT EXISTS mis_day_idx ON mis.detail(kind,business_day);
CREATE INDEX IF NOT EXISTS mis_barcode_idx ON mis.detail(barcode) WHERE barcode IS NOT NULL;
CREATE TABLE IF NOT EXISTS mis.control(
 bid text NOT NULL,tab text NOT NULL,rn int NOT NULL,attrs jsonb NOT NULL,PRIMARY KEY(bid,tab,rn),
 FOREIGN KEY(bid,tab,rn) REFERENCES mis_raw.source_row);
-- One accepted version per complete day. Conflicting re-exports stay available for review.
CREATE TABLE IF NOT EXISTS mis.day_version(
 kind text NOT NULL,business_day date NOT NULL,bid text NOT NULL REFERENCES mis_raw.batch,
 signature text NOT NULL,records integer NOT NULL,selected boolean NOT NULL DEFAULT false,
 PRIMARY KEY(kind,business_day,bid));
CREATE UNIQUE INDEX IF NOT EXISTS one_day_version ON mis.day_version(kind,business_day) WHERE selected;
CREATE OR REPLACE VIEW mis.current_day AS
 SELECT d.* FROM mis.detail d JOIN mis.day_version v USING(kind,business_day,bid) WHERE v.selected;
CREATE OR REPLACE VIEW mis.snapshots AS
 SELECT d.*,b.period_start,b.period_end,b.observed,
 dense_rank() OVER (PARTITION BY d.kind,d.product ORDER BY b.period_end DESC,b.observed DESC,b.id) AS version_rank
 FROM mis.detail d JOIN mis_raw.batch b ON b.id=d.bid WHERE d.kind IN ('fg','schedule','jobs','demand','customer_pallet');
CREATE OR REPLACE VIEW analytics.imports AS
 SELECT b.kind,b.product,b.period_start,b.period_end,b.observed,b.loaded_at,b.detail,b.controls,b.age_rows,b.layout_rows,
 b.checks,b.id AS batch_id,count(f.file_sha) AS source_count FROM mis_raw.batch b JOIN mis_raw.source_file f ON b.id=f.bid GROUP BY b.id;
CREATE OR REPLACE VIEW analytics.review_needed AS
 SELECT a.kind,a.business_day,a.records AS new_rows,b.records AS published_rows,a.bid AS candidate,b.bid AS published
 FROM mis.day_version a JOIN mis.day_version b USING(kind,business_day) WHERE b.selected AND NOT a.selected AND a.signature<>b.signature;
CREATE OR REPLACE VIEW analytics.production_detail AS
 SELECT kind,business_day,shift_no,machine,release_no,mold,qty AS good_qty,meter_qty,(attrs->>'cycle')::numeric AS cycle_time,bid AS batch_id,rn AS source_row
 FROM mis.current_day WHERE kind IN ('tube','cap_meter','ink');
CREATE OR REPLACE VIEW analytics.production_shift AS
 SELECT kind,business_day,shift_no,machine,count(*) AS records,sum(good_qty)::bigint AS good_qty,
 sum(meter_qty)::bigint AS known_meter_qty,count(*) FILTER(WHERE meter_qty IS NULL) AS missing_meter_rows,
 CASE WHEN count(meter_qty)=count(*) THEN sum(meter_qty-good_qty)::bigint END AS meter_minus_good
 FROM analytics.production_detail GROUP BY kind,business_day,shift_no,machine;
CREATE OR REPLACE VIEW analytics.cap_pack AS
 SELECT business_day,shift_no,machine,release_no,mold,barcode,qty AS packed_qty FROM mis.current_day WHERE kind='cap_pack';
CREATE OR REPLACE VIEW analytics.cap_comparison AS
 WITH meter AS (SELECT business_day,shift_no,machine,release_no,sum(good_qty) good_qty FROM analytics.production_detail WHERE kind='cap_meter' GROUP BY 1,2,3,4),
 pack AS (SELECT business_day,shift_no,machine,release_no,sum(packed_qty) packed_qty FROM analytics.cap_pack GROUP BY 1,2,3,4)
 SELECT * FROM meter FULL JOIN pack USING(business_day,shift_no,machine,release_no);
CREATE OR REPLACE VIEW analytics.pallet_event AS
 SELECT kind,business_day,barcode,release_no,qty,machine,shift_no AS production_shift,(attrs->>'prod_day')::date production_day,
 (attrs->>'scan_at')::timestamp scan_at,(attrs->>'scan_day')::date scan_day,(attrs->>'scan_shift')::int scan_shift,
 (attrs->>'transaction_at')::timestamp transaction_at,diameter,status
 FROM mis.current_day WHERE kind IN ('scan','cancel');
CREATE OR REPLACE VIEW analytics.scan_shift AS
 SELECT scan_day,scan_shift,diameter,count(*) AS pallets,sum(qty)::bigint AS pieces,
 EXISTS(SELECT 1 FROM mis.day_version v WHERE v.kind='scan' AND v.selected AND v.business_day=p.scan_day)
 AND EXISTS(SELECT 1 FROM mis.day_version v WHERE v.kind='scan' AND v.selected AND v.business_day=p.scan_day+1) AS both_calendar_days_present
 FROM analytics.pallet_event p WHERE kind='scan' AND nullif(diameter,'') IS NOT NULL GROUP BY scan_day,scan_shift,diameter;
CREATE OR REPLACE VIEW analytics.qc_inspection AS
 SELECT business_day,release_no,status AS inspection_group,attrs->>'disposition' AS disposition,bid AS batch_id,rn AS source_row
 FROM mis.current_day WHERE kind='qc';
CREATE OR REPLACE VIEW analytics.fg_inventory AS
 SELECT period_end AS snapshot_day,product,release_no,customer,qty AS available_qty,(attrs->>'stock_days')::int AS stock_days,
 (attrs->>'over3')::boolean AS over_3m,(attrs->>'over6')::boolean AS over_6m,
 CASE WHEN (attrs->>'over6')::boolean THEN 'over_6m' WHEN (attrs->>'over3')::boolean THEN 'over_3_to_6m' ELSE 'other' END AS age_band
 FROM mis.snapshots WHERE kind='fg' AND version_rank=1;
CREATE OR REPLACE VIEW analytics.schedule AS
 SELECT observed AS file_time,release_no,attrs->>'order_no' AS order_no,customer,status,qty AS order_qty,diameter,
 (attrs->>'planned')::date AS scheduled,(attrs->>'final_date')::date AS final_scheduled
 FROM mis.snapshots WHERE kind='schedule' AND version_rank=1;
CREATE OR REPLACE VIEW analytics.active_jobs AS
 SELECT observed AS file_time,release_no,customer,machine,diameter,(attrs->>'target')::bigint AS target,qty AS primary_qty,(attrs->>'aux')::bigint AS parenthetical_qty
 FROM mis.snapshots WHERE kind='jobs' AND version_rank=1;
CREATE OR REPLACE VIEW analytics.monthly_demand AS
 SELECT observed AS file_time,business_day AS demand_month,diameter,(attrs->>'target')::bigint demand,qty produced,
 (attrs->>'shipped')::bigint shipped,(attrs->>'pending')::bigint pending
 FROM mis.snapshots WHERE kind='demand' AND version_rank=1;
CREATE OR REPLACE VIEW analytics.customer_pallet_stock AS
 SELECT observed AS file_time,barcode,release_no,machine,status,qty FROM mis.snapshots WHERE kind='customer_pallet' AND tab='Customer In Summary' AND version_rank=1;
CREATE OR REPLACE VIEW mis.period_detail AS
 SELECT d.*,b.period_start,b.period_end,b.observed,dense_rank() OVER (PARTITION BY d.kind,d.product,b.period_start,b.period_end ORDER BY b.observed DESC,b.id) AS version_rank
 FROM mis.detail d JOIN mis_raw.batch b ON b.id=d.bid WHERE d.kind IN ('finished','available','shipped','shipping_plan','variance');
CREATE OR REPLACE VIEW analytics.period_reports AS
 SELECT kind,product,period_start,period_end,bid AS batch_id,release_no,customer,machine,status,diameter,qty,
 (attrs->>'target')::bigint AS target,(attrs->>'aux')::bigint AS parenthetical_qty,(attrs->>'pallets')::bigint pallets,
 (attrs->>'completion')::date AS completion FROM mis.period_detail WHERE version_rank=1;
COMMENT ON VIEW analytics.period_reports IS 'Choose exactly one report kind and non-overlapping periods. Do not sum different measurement types.';
CREATE OR REPLACE VIEW analytics.report_controls AS
 SELECT b.kind,b.period_start,b.period_end,b.id AS batch_id,c.tab,c.attrs->>'machine' AS machine,c.attrs->>'shift' AS shift_no,
 c.attrs->>'diameter' AS diameter,(c.attrs->>'qty')::bigint AS control_qty,(c.attrs->>'meter')::bigint AS control_meter
 FROM mis.control c JOIN mis_raw.batch b ON c.bid=b.id;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO mis_reader;
COMMIT;
\ir assembly.sql
\ir lifecycle.sql
\ir cap_alert.sql
\ir mis_pair.sql
\ir operations.sql
\ir quality.sql
