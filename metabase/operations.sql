-- MIS daily production, order due dates and pallet events. Independent of external cap stock.
BEGIN;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE OR REPLACE VIEW analytics.mis_job_shifts AS
WITH records AS (
 SELECT b.period_start,b.period_end,d.business_day,d.release_no,d.kind,d.machine,d.shift_no,d.rn AS source_row,d.qty AS good_qty,
 CASE WHEN r.raw->>'Finished' ~ '^[0-9]+$' THEN (r.raw->>'Finished')::bigint END AS before_qty,
 CASE WHEN r.raw->>'Target' ~ '^[0-9]+$' THEN (r.raw->>'Target')::bigint END AS target_qty,
 d.meter_qty,mis.report_date(r.raw->>'FinalScheduledDate') AS planned_day
 FROM mis.current_day d JOIN mis_raw.batch b ON b.id=d.bid JOIN mis_raw.source_row r USING(bid,tab,rn)
 WHERE (d.kind='cap_meter' OR (d.kind='tube' AND d.machine ~* '^T[0-9]')) AND nullif(d.release_no,'') IS NOT NULL
 AND d.business_day BETWEEN b.period_start AND b.period_end
), seq AS (
 SELECT *,row_number() OVER w AS pos,lag(before_qty+good_qty) OVER w AS prev_after,
 count(*) OVER(PARTITION BY kind,release_no,business_day,shift_no) AS shift_rows
 FROM records WINDOW w AS (PARTITION BY kind,release_no ORDER BY business_day,shift_no,source_row)
)
SELECT *, CASE WHEN shift_rows<>1 THEN '同班多行' WHEN before_qty IS NULL AND pos=1 AND good_qty>=0 AND good_qty=lead(before_qty) OVER w2 THEN '次班验证首班' WHEN before_qty IS NULL THEN '缺班前累计'
 WHEN good_qty IS NULL OR good_qty<0 THEN '核对良品数' WHEN pos=1 THEN '首条记录'
 WHEN prev_after IS NULL AND pos=2 AND lag(good_qty) OVER w2=before_qty THEN '衔接一致' WHEN prev_after IS NULL THEN '上班缺累计' WHEN prev_after<>before_qty THEN '累计不连续' ELSE '衔接一致' END AS check_note
FROM seq WINDOW w2 AS (PARTITION BY kind,release_no ORDER BY pos);

CREATE OR REPLACE VIEW analytics.mis_job_progress AS
WITH streams AS (
 SELECT release_no,kind,max(business_day) last_day,
 (array_agg(machine ORDER BY pos DESC))[1] last_machine,
 (array_agg(planned_day ORDER BY pos DESC))[1] planned,
 (array_agg(target_qty ORDER BY pos DESC))[1] target,
 CASE WHEN count(*)>1 AND bool_and(check_note IN ('首条记录','次班验证首班','衔接一致'))
 AND count(target_qty)=count(*) AND min(target_qty)=max(target_qty) AND min(target_qty)>0 AND bool_and(shift_no IN ('1','2','3'))
 THEN (array_agg(before_qty+good_qty ORDER BY pos DESC))[1] END AS produced
 FROM analytics.mis_job_shifts GROUP BY 1,2
), joined AS (
 SELECT release_no,t.last_day tube_day,c.last_day cap_day,t.last_machine tube_line,c.last_machine cap_line,t.planned,
 t.target tube_target,c.target cap_target,t.produced tube_total,c.produced cap_total,
 CASE WHEN t.target=c.target THEN c.produced-t.produced END delta,
 CASE WHEN t.produced IS NOT NULL THEN greatest(0,t.target-t.produced) END tube_left,
 CASE WHEN c.produced IS NOT NULL THEN greatest(0,c.target-c.produced) END cap_left
 FROM (SELECT * FROM streams WHERE kind='tube') t FULL JOIN (SELECT * FROM streams WHERE kind='cap_meter') c USING(release_no)
)
SELECT *,round(100.0*tube_total/nullif(tube_target,0),1) tube_pct,round(100.0*cap_total/nullif(cap_target,0),1) cap_pct FROM joined;
-- Restrict all three measures to the same report coverage. Aggregate each input before joining.
CREATE OR REPLACE VIEW analytics.mis_cap_output AS
WITH common_days AS (
 SELECT DISTINCT g.d::date AS d FROM mis_raw.batch b CROSS JOIN LATERAL generate_series(b.period_start::timestamp,b.period_end::timestamp,interval '1 day') g(d)
 WHERE b.kind='cap_meter' AND b.detail>0 AND EXISTS (SELECT 1 FROM mis_raw.batch p WHERE p.kind='cap_pack' AND p.detail>0 AND g.d::date BETWEEN p.period_start AND p.period_end)
), m AS (
 SELECT release_no,CASE WHEN count(*)=count(meter_qty) AND min(meter_qty)>=0 THEN sum(meter_qty)::bigint END meter,
 sum(good_qty)::bigint good FROM analytics.production_detail JOIN common_days ON business_day=d WHERE kind='cap_meter' GROUP BY 1
), p AS (
 SELECT release_no,sum(packed_qty)::bigint packed FROM analytics.cap_pack JOIN common_days ON business_day=d GROUP BY 1
)
SELECT release_no,meter,good,packed,meter-good AS meter_delta,packed-good AS pack_delta FROM m FULL JOIN p USING(release_no);
CREATE OR REPLACE VIEW analytics.mis_due AS
WITH schedule AS (
 SELECT DISTINCT ON (release_no) release_no,attrs->>'order_no' order_no,mis.report_date(raw->>'RequestedDate') requested,
 (attrs->>'final_date')::date planned,customer FROM mis.assembly_source WHERE kind='schedule' AND n=1 ORDER BY release_no,as_of DESC
), fg AS (
 SELECT d.release_no,min(mis.report_date(r.raw->>'RequestedDate2')) requested,min((d.attrs->>'completion')::date) completed,min(d.customer) customer
 FROM mis.snapshots d JOIN mis_raw.source_row r USING(bid,tab,rn) WHERE d.kind='fg' AND d.product='Tube' AND d.version_rank=1 GROUP BY 1 HAVING count(*)=1
), finishes AS (
 SELECT release_no,completion FROM analytics.period_reports WHERE (kind='finished' AND product='Tube') OR kind='shipping_plan'
 UNION ALL SELECT release_no,completed FROM fg
), dated AS (
 SELECT release_no,CASE WHEN count(DISTINCT completion)=1 THEN min(completion) END actual,count(DISTINCT completion)>1 conflict
 FROM finishes GROUP BY 1
), matched AS (
 SELECT a.release_no,a.tube_line,a.tube_target,a.tube_total,a.tube_left,a.tube_pct,a.tube_day,
 max(a.tube_day) OVER () AS last_report,coalesce(f.customer,s.customer) customer,s.order_no,
 coalesce(f.requested,s.requested) requested,coalesce(a.planned,s.planned) planned,d.actual,d.conflict,
 CASE WHEN f.requested IS NOT NULL THEN '成品库存表' WHEN s.requested IS NOT NULL THEN '排产总表' END requested_source
 FROM analytics.mis_job_progress a LEFT JOIN schedule s USING(release_no) LEFT JOIN fg f USING(release_no) LEFT JOIN dated d USING(release_no)
 WHERE a.tube_day IS NOT NULL
)
SELECT *,actual-requested AS late_days,
 CASE WHEN conflict THEN '完工日期不一致' WHEN requested IS NULL THEN '缺客户要求日'
 WHEN actual<=requested THEN '按期完工' WHEN actual>requested THEN '晚完工'
 WHEN requested<last_report THEN '已过要求日，未见完工' WHEN requested<=last_report+3 THEN '三天内到期，未见完工'
 WHEN planned>requested THEN '计划晚于要求日' ELSE '未见完工' END AS due_status,
 CASE WHEN NOT coalesce(conflict,false) AND actual IS NULL AND (requested<=last_report+3 OR planned>requested) THEN 1 ELSE 0 END AS follow_up
FROM matched;
CREATE OR REPLACE VIEW analytics.mis_pallet_trace AS
WITH e AS (
 SELECT barcode,release_no,count(*) FILTER(WHERE kind='scan') AS scans,count(*) FILTER(WHERE kind='cancel') AS cancels,
 min(production_day) prod_day,min(scan_at) scan_at,max(transaction_at) FILTER(WHERE kind='cancel') cancel_at,
 min(machine) machine,min(production_shift) shift_no,(array_agg(status ORDER BY scan_at DESC) FILTER(WHERE kind='scan'))[1] AS scan_status,
 CASE WHEN min(qty)=max(qty) THEN min(qty) END qty, count(DISTINCT production_day)>1 OR count(DISTINCT qty)>1 AS conflict
 FROM analytics.pallet_event WHERE nullif(barcode,'') IS NOT NULL GROUP BY 1,2
), c AS (
 SELECT d.release_no,d.barcode,min(d.machine) machine,min(d.status) AS client_status,min(d.qty) qty,
 min(mis.report_date(r.raw->>'ProdDate')) prod_day,min(r.raw->>'Shift') shift_no,min(r.raw->>'Location') location,min(d.period_end) AS list_day
 FROM mis.snapshots d JOIN mis_raw.source_row r USING(bid,tab,rn)
 WHERE d.kind='customer_pallet' AND d.tab='Customer In Summary' AND d.version_rank=1 AND nullif(d.barcode,'') IS NOT NULL GROUP BY 1,2 HAVING count(*)=1
), joined AS (
 SELECT barcode,release_no,coalesce(e.scans,0) scans,coalesce(e.cancels,0) cancels,
 coalesce(e.prod_day,c.prod_day) prod_day,e.scan_at,e.cancel_at,coalesce(e.machine,c.machine) machine,coalesce(e.shift_no,c.shift_no) shift_no,
 e.scan_status,CASE WHEN e.release_no IS NULL THEN c.qty ELSE e.qty END AS qty,
 CASE WHEN e.release_no IS NULL OR e.qty=c.qty THEN c.client_status END client_status,
 CASE WHEN e.release_no IS NULL OR e.qty=c.qty THEN c.location END location,c.list_day,
 coalesce(e.conflict,false) OR (c.release_no IS NOT NULL AND e.release_no IS NOT NULL AND e.qty IS DISTINCT FROM c.qty) AS conflict
 FROM e FULL JOIN c USING(barcode,release_no)
)
SELECT *,scan_at::date-prod_day AS days_to_scan,
 CASE WHEN conflict THEN '记录有差异' WHEN cancels>0 AND scan_at>cancel_at THEN '取消后再扫码'
 WHEN cancels>0 AND scans>0 THEN '扫码后取消' WHEN cancels>0 THEN '仅见取消'
 WHEN scans>0 THEN '有转仓扫码' ELSE '仅见客户库存表' END AS trace_status
FROM joined;
GRANT SELECT ON analytics.mis_job_shifts,analytics.mis_job_progress,analytics.mis_cap_output,analytics.mis_due,analytics.mis_pallet_trace TO mis_reader;
COMMIT;
