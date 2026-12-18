-- Inspection grain is the published source record. Keep its verdict independent of disposition.
BEGIN;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE OR REPLACE VIEW analytics.mis_quality_trace AS
WITH qc AS MATERIALIZED (
 SELECT * FROM analytics.qc_inspection
), production AS MATERIALIZED (
 SELECT d.release_no,d.business_day,d.machine,nullif(btrim(r.raw->>'ProductName'),'') product_name
 FROM mis.current_day d JOIN mis_raw.source_row r USING(bid,tab,rn)
 WHERE d.kind='tube' AND d.machine ~* '^T[0-9]'
), lines AS (
 SELECT k.release_no,k.business_day,count(DISTINCT p.machine) line_count,
 string_agg(DISTINCT p.machine,', ' ORDER BY p.machine) AS tube_lines,max(p.business_day) last_production,
 CASE WHEN count(DISTINCT p.product_name)=1 THEN min(p.product_name) END AS tube_product
 FROM (SELECT DISTINCT release_no,business_day FROM qc) k
 JOIN production p ON p.release_no=k.release_no AND p.business_day<=k.business_day
 GROUP BY 1,2
), stock AS (
 SELECT d.release_no,CASE WHEN count(DISTINCT d.customer)=1 THEN min(d.customer) END customer,
 CASE WHEN count(DISTINCT nullif(btrim(r.raw->>'Product'),''))=1 THEN min(nullif(btrim(r.raw->>'Product'),'')) END product_name
 FROM mis.detail d JOIN mis_raw.source_row r USING(bid,tab,rn)
 WHERE d.kind='fg' AND d.product='Tube' GROUP BY 1
)
SELECT q.business_day,q.release_no,q.inspection_group,q.disposition,
 q.inspection_group IN ('Fail Minor','Fail Major','Fail Critical') failed,
 CASE q.inspection_group WHEN 'Pass' THEN '通过' WHEN 'Fail Minor' THEN '轻微不合格' WHEN 'Fail Major' THEN '主要不合格' WHEN 'Fail Critical' THEN '严重不合格' ELSE '未分类' END verdict,
 CASE q.disposition WHEN 'held' THEN '暂扣' WHEN 'approved' THEN '管理批准' WHEN 'unknown' THEN '未标明' ELSE CASE WHEN q.inspection_group='Pass' THEN '—' ELSE '未标明' END END resolution,
 o.order_no,coalesce(nullif(o.customer,''),s.customer) customer,coalesce(nullif(o.product_name,''),l.tube_product,s.product_name) product_name,
 l.tube_lines,coalesce(l.line_count,0) line_count,l.last_production,q.batch_id,q.source_row
FROM qc q LEFT JOIN lines l USING(release_no,business_day)
 LEFT JOIN analytics.order_directory o USING(release_no)
 LEFT JOIN stock s USING(release_no);
COMMENT ON VIEW analytics.mis_quality_trace IS 'One row per inspection. Tube lines by full release through inspection day are contextual, not a defect attribution. Approval is not a pass.';
GRANT SELECT ON analytics.mis_quality_trace TO mis_reader;
DO $$ BEGIN IF (SELECT count(*) FROM analytics.mis_quality_trace)<>(SELECT count(*) FROM analytics.qc_inspection)
 THEN RAISE EXCEPTION 'Quality join changed inspection count'; END IF; END $$;
COMMIT;
