-- Order analysis. Metabase sees only the named business attributes, never source notes.
BEGIN;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE OR REPLACE VIEW mis.assembly_source AS
WITH batches AS (
 SELECT DISTINCT ON(kind,period_end) kind,period_end,observed,id FROM mis_raw.batch
 WHERE kind IN ('schedule','jobs','cap_stock') AND detail>0 ORDER BY kind,period_end,observed DESC,id
)
SELECT b.period_end AS as_of,b.observed,d.kind,d.release_no,d.customer,d.machine,d.qty,d.diameter,d.attrs,d.status,
 r.raw, count(*) OVER(PARTITION BY b.id,d.release_no) AS n
FROM batches b JOIN mis.detail d ON d.bid=b.id JOIN mis_raw.source_row r USING (bid,tab,rn);
CREATE OR REPLACE VIEW analytics.cap_balance_history AS
WITH base AS (
 SELECT as_of,release_no FROM mis.assembly_source WHERE kind IN ('jobs','cap_stock') GROUP BY 1,2
), paired AS (
 SELECT u.as_of,u.release_no,s.attrs->>'order_no' AS order_no,coalesce(j.customer,s.customer) AS customer,
 j.observed AS job_time,c.observed AS stock_time,s.observed AS plan_time,j.machine,j.diameter,
 trim(s.raw->>'Product') AS product_name,trim(s.raw->>'CapStyle') AS cap_style,trim(s.raw->>'CapColor') AS cap_color,
 (j.attrs->>'target')::bigint AS target_qty,j.qty AS produced_qty,(j.attrs->>'aux')::bigint AS qty_note,
 (c.attrs->>'received')::bigint AS cap_in,(c.attrs->>'consumed')::bigint AS cap_used,c.qty AS on_hand,
 (c.attrs->>'last_movement')::date AS last_movement,s.qty AS plan_qty,
 CASE WHEN j.n>1 OR c.n>1 OR s.n>1 THEN 'ambiguous'
 WHEN concat_ws(' ',s.raw->>'Product',s.raw->>'ReleaseStatusNotes',s.raw->>'SalesOrderItemRequests') ~* 'caps?[[:space:]]*only' OR trim(s.raw->>'TubeLength')='0' THEN 'check_product'
 WHEN j.release_no IS NULL THEN 'no_job'
 WHEN j.diameter IS NULL OR j.diameter !~* '^D[0-9]' OR j.machine !~* '^T[0-9]' THEN 'non_tube'
 WHEN s.release_no IS NULL OR coalesce(trim(s.raw->>'CapStyle'),'') IN ('','NA','N/A') OR coalesce(trim(s.raw->>'TubeLength'),'')='' THEN 'check_plan'
 WHEN j.attrs->>'aux' IS NOT NULL OR j.qty IS NULL OR j.qty<0 OR (j.attrs->>'target')::bigint IS DISTINCT FROM s.qty THEN 'check_qty'
 WHEN c.release_no IS NULL THEN 'no_stock'
 WHEN c.qty<0 THEN 'negative'
 WHEN c.qty<>(c.attrs->>'received')::bigint-(c.attrs->>'consumed')::bigint THEN 'stock_mismatch'
 WHEN c.attrs->>'last_movement' IS NULL AND c.qty=0 THEN 'no_movement'
 WHEN j.qty>=s.qty THEN 'complete'
 WHEN c.qty>=s.qty-j.qty THEN 'enough' ELSE 'short' END AS result
 FROM base u
 LEFT JOIN (SELECT DISTINCT ON (as_of,release_no) * FROM mis.assembly_source WHERE kind='jobs' ORDER BY as_of,release_no,n) j USING (as_of,release_no)
 LEFT JOIN (SELECT DISTINCT ON (as_of,release_no) * FROM mis.assembly_source WHERE kind='cap_stock' ORDER BY as_of,release_no,n) c USING (as_of,release_no)
 LEFT JOIN (SELECT DISTINCT ON (as_of,release_no) * FROM mis.assembly_source WHERE kind='schedule' ORDER BY as_of,release_no,n) s USING (as_of,release_no)
)
SELECT *,CASE WHEN result NOT IN ('ambiguous','check_product','no_job','non_tube','check_qty') AND target_qty IS NOT NULL AND produced_qty IS NOT NULL THEN greatest(target_qty-produced_qty,0) END AS remaining_qty,
 CASE WHEN result IN ('enough','short') THEN on_hand-(target_qty-produced_qty) END AS estimated_surplus,
 CASE WHEN result IN ('enough','short') THEN round(100.0*on_hand/nullif(target_qty-produced_qty,0),1) END AS coverage_pct,
 CASE result WHEN 'ambiguous' THEN '单号有多行，待核实' WHEN 'check_product' THEN '单盖或零管长，排除' WHEN 'no_job' THEN '缺同日在产记录'
 WHEN 'non_tube' THEN '非标准软管工单' WHEN 'check_plan' THEN '缺同日排产或盖型' WHEN 'check_qty' THEN '核对订单或累计量'
 WHEN 'no_stock' THEN '缺同日库存' WHEN 'negative' THEN '负库存，待盘点' WHEN 'no_movement' THEN '无收发记录，待盘点'
 WHEN 'stock_mismatch' THEN '收发与余额不符' WHEN 'complete' THEN '已达目标' WHEN 'enough' THEN '账面够用' ELSE '账面不足' END AS verdict
FROM paired;
CREATE OR REPLACE VIEW analytics.order_directory AS
WITH orders AS (
 SELECT DISTINCT ON(release_no) release_no,attrs->>'order_no' AS order_no,customer,qty AS plan_qty,status,as_of AS plan_day,
 trim(raw->>'Product') AS product_name,trim(raw->>'CapStyle') AS cap_style,trim(raw->>'CapColor') AS cap_color,
 (concat_ws(' ',raw->>'Product',raw->>'ReleaseStatusNotes',raw->>'SalesOrderItemRequests') ~* 'caps?[[:space:]]*only' OR trim(raw->>'TubeLength')='0') AS check_product
 FROM mis.assembly_source WHERE kind='schedule' AND n=1 ORDER BY release_no,as_of DESC
), keys AS (SELECT DISTINCT release_no FROM mis.detail WHERE nullif(release_no,'') IS NOT NULL)
SELECT k.release_no,o.order_no,o.customer,o.plan_qty,o.status,o.plan_day,o.product_name,o.cap_style,o.cap_color,o.check_product FROM keys k LEFT JOIN orders o USING(release_no);
CREATE OR REPLACE VIEW analytics.order_daily AS
WITH movement AS (
 SELECT business_day,release_no,kind,qty,machine,barcode,status FROM mis.current_day WHERE kind IN ('tube','cap_meter','cap_pack','scan','cancel','qc')
)
SELECT business_day,release_no,
 sum(qty) FILTER(WHERE kind='tube')::bigint tube_good,
 sum(qty) FILTER(WHERE kind='cap_meter')::bigint cap_good,
 sum(qty) FILTER(WHERE kind='cap_pack')::bigint cap_packed,
 sum(qty) FILTER(WHERE kind='scan')::bigint scan_qty,
 count(*) FILTER(WHERE kind='scan') AS scan_pallets,
 count(*) FILTER(WHERE kind='cancel') AS cancellations,
 count(*) FILTER(WHERE kind='qc') AS inspections,
 count(*) FILTER(WHERE kind='qc' AND status<>'Pass') AS failed_inspections,
 string_agg(DISTINCT machine,', ' ORDER BY machine) FILTER(WHERE kind='tube') AS tube_lines,
 string_agg(DISTINCT machine,', ' ORDER BY machine) FILTER(WHERE kind='cap_meter') AS cap_lines
FROM movement GROUP BY business_day,release_no;
COMMENT ON VIEW analytics.cap_balance_history IS 'Same-day snapshots. One cap per remaining tube, no safety stock. Missing and negative balances never imply zero. Only enough / short have an estimated surplus.';
GRANT SELECT ON analytics.cap_balance_history,analytics.order_directory,analytics.order_daily TO mis_reader;
COMMIT;

