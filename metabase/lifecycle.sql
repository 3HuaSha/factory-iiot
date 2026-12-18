-- Order reporting. Use only accepted daily versions and single ranked snapshots.
BEGIN;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE OR REPLACE FUNCTION mis.report_date(v text) RETURNS date LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
 IF btrim(v) ~ '^\d{1,2}/\d{1,2}/\d{4}$' THEN RETURN to_date(btrim(v),'MM/DD/YYYY'); END IF;
 IF btrim(v) ~ '^\d{4}-\d{2}-\d{2}($|T)' THEN RETURN left(btrim(v),10)::date; END IF;
 RETURN null;
EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN RETURN null;
END $$;
CREATE OR REPLACE VIEW analytics.order_profile AS
WITH plan AS (
 SELECT DISTINCT ON (release_no) release_no, diameter, as_of,
 mis.report_date(raw->>'RequestedDate') requested,mis.report_date(raw->>'ReleasePODate') po_day,
 (attrs->>'planned')::date scheduled,(attrs->>'final_date')::date final_scheduled
 FROM mis.assembly_source WHERE kind='schedule' AND n=1 ORDER BY release_no,as_of DESC
), stock AS (
 SELECT d.release_no, min(d.product) product,min(d.period_end) stock_day,min(d.qty) stock_qty,
 min(d.customer) customer,min((d.attrs->>'completion')::date) completion,
 min(mis.report_date(r.raw->>'RequestedDate2')) requested,
 min(mis.report_date(r.raw->>'ReleaseEnteredDate')) entered
 FROM mis.snapshots d JOIN mis_raw.source_row r USING (bid,tab,rn)
 WHERE d.kind='fg' AND d.version_rank=1 GROUP BY d.release_no HAVING count(*)=1
), periods AS (
 SELECT release_no,period_start,period_end,kind,product,completion,customer,qty,diameter,pallets
 FROM analytics.period_reports WHERE kind IN ('finished','shipped','available','shipping_plan')
), last_period AS (
 SELECT DISTINCT ON (release_no) release_no,period_start,period_end FROM periods
 ORDER BY release_no,period_end DESC,period_start DESC
), latest_daily AS (
 SELECT release_no,max(business_day) last_day FROM analytics.order_daily GROUP BY release_no
), windowed AS (
 SELECT c.release_no,
 CASE WHEN t.last_day>p.period_end OR p.period_end IS NULL THEN t.last_day-7 ELSE p.period_start END window_start,
 CASE WHEN t.last_day>p.period_end OR p.period_end IS NULL THEN t.last_day ELSE p.period_end END window_end
 FROM analytics.order_directory c LEFT JOIN last_period p USING(release_no) LEFT JOIN latest_daily t USING(release_no)
), reports AS (
 SELECT a.release_no,min(a.customer) customer,min(a.diameter) diameter,
 CASE WHEN count(*) FILTER(WHERE kind='finished')=1 THEN min(qty) FILTER(WHERE kind='finished') END finished_qty,
 CASE WHEN count(*) FILTER(WHERE kind='shipped')=1 THEN min(qty) FILTER(WHERE kind='shipped') END shipped_qty,
 CASE WHEN count(*) FILTER(WHERE kind='available')=1 THEN min(qty) FILTER(WHERE kind='available') END available_qty,
 CASE WHEN count(DISTINCT completion)=1 THEN min(completion) END completion,
 count(DISTINCT completion)>1 date_conflict,count(*)>count(distinct kind) ambiguous
 FROM periods a JOIN windowed w USING(release_no) WHERE a.period_start=w.window_start AND a.period_end=w.window_end GROUP BY a.release_no
), measured AS (
 SELECT a.release_no,sum(tube_good)::bigint tube_good,sum(cap_good)::bigint cap_good,sum(cap_packed)::bigint cap_packed,
 sum(scan_qty)::bigint scan_qty, sum(scan_pallets)::bigint scan_pallets,
 sum(inspections)::bigint inspections,sum(failed_inspections)::bigint failed
 FROM analytics.order_daily a JOIN windowed w USING(release_no)
 WHERE a.business_day BETWEEN w.window_start AND w.window_end GROUP BY a.release_no
), balance AS (
 SELECT DISTINCT ON (release_no) release_no,as_of,target_qty,produced_qty,remaining_qty,on_hand,estimated_surplus,verdict,result
 FROM analytics.cap_balance_history ORDER BY release_no,as_of DESC
)
SELECT d.release_no,d.order_no,coalesce(d.customer,f.customer,r.customer) AS customer,d.product_name,d.cap_style,d.cap_color,d.plan_day,d.plan_qty,
 coalesce(p.diameter,r.diameter) AS diameter,p.po_day,f.entered,coalesce(f.requested,p.requested) AS requested,p.scheduled,p.final_scheduled,
 CASE WHEN NOT coalesce(r.date_conflict,false) AND (f.completion IS NULL OR r.completion IS NULL OR f.completion=r.completion)
 THEN coalesce(f.completion,r.completion) END AS actual_completion,
 w.window_start,w.window_end,m.tube_good,m.cap_good,m.cap_packed,m.scan_qty,m.scan_pallets,m.inspections,m.failed,
 r.finished_qty,r.shipped_qty,r.available_qty,f.stock_qty,f.stock_day,f.product AS stock_product,
 b.as_of AS balance_day,b.on_hand,b.estimated_surplus,b.verdict,b.target_qty,b.produced_qty,b.remaining_qty,
 CASE WHEN b.result IN ('enough','short','complete','negative','no_movement','no_stock','stock_mismatch') AND b.target_qty>0
 THEN round(100.0*b.produced_qty/b.target_qty,1) END AS historical_pct,
 d.check_product,
 nullif(concat_ws('；',CASE WHEN d.check_product THEN '单盖或零管长，核实产品' END,
 CASE WHEN r.ambiguous THEN '同表多行，核实数量' END,
 CASE WHEN r.date_conflict OR f.completion<>r.completion THEN '完工日冲突' END,
 CASE WHEN f.requested<>p.requested THEN '要求日有变，取成品表' END,
 CASE WHEN d.plan_qty IS NULL THEN '缺排产' END), '') AS caution
FROM analytics.order_directory d JOIN windowed w USING(release_no)
LEFT JOIN plan p USING(release_no) LEFT JOIN stock f USING(release_no) LEFT JOIN reports r USING(release_no)
LEFT JOIN measured m USING(release_no) LEFT JOIN balance b USING(release_no);
COMMENT ON VIEW analytics.order_profile IS 'One row per release. Latest matching report interval per job. Newer daily data falls back to eight calendar days. Never treat period output as cumulative progress.';

CREATE OR REPLACE VIEW analytics.order_events AS
WITH dates AS (
 SELECT release_no,po_day,entered,actual_completion,stock_day,stock_qty,plan_day,plan_qty,requested
 FROM analytics.order_profile
)
SELECT d.release_no,x.event_day,x.event,x.qty,x.source,x.detail
FROM dates d CROSS JOIN LATERAL (VALUES
 (d.po_day,'订单日期',NULL::bigint,'排产总表','ReleasePODate'),
 (d.entered,'录入工单',NULL::bigint,'成品库存','ReleaseEnteredDate'),
 (d.plan_day,'排产快照',d.plan_qty,'排产总表','文件日期，非排产操作时间'),
 (d.actual_completion,'实际完工',NULL::bigint,'完工记录','按报表内完成日期'),
 (d.stock_day,'成品库存快照',d.stock_qty,'成品库存','当天可用量')
) AS x(event_day,event,qty,source,detail) WHERE x.event_day IS NOT NULL
UNION ALL
SELECT release_no,business_day,v.event,v.qty,v.source,v.detail FROM analytics.order_daily
CROSS JOIN LATERAL (VALUES
 ('软管良品',tube_good,'软管日报',tube_lines),('盖子良品',cap_good,'盖子计数器日报',cap_lines),
 ('盖子包装',cap_packed,'盖子包装日报','包装件数'),
 ('转仓扫码',scan_qty,'托盘转仓表',scan_pallets||' 条扫码'),
 ('取消托盘',NULL::bigint,'取消托盘表',CASE WHEN cancellations>0 THEN cancellations||' 条取消' END)
) AS v(event,qty,source,detail) WHERE v.qty IS NOT NULL OR (v.event='取消托盘' AND v.detail IS NOT NULL)
UNION ALL
SELECT release_no,business_day,'质量检验',NULL::bigint,'质检汇总',inspection_group||coalesce(' / '||CASE disposition WHEN 'held' THEN '暂扣' WHEN 'approved' THEN '管理批准' END,'') FROM analytics.qc_inspection
UNION ALL
SELECT release_no,as_of,'盖仓快照',on_hand,'盖子仓库存',verdict FROM analytics.cap_balance_history WHERE stock_time IS NOT NULL
UNION ALL
SELECT release_no,as_of,'在产快照',produced_qty,'在产工单','累计完成量，目标 '||coalesce(target_qty::text,'待核') FROM analytics.cap_balance_history WHERE job_time IS NOT NULL AND result NOT IN ('ambiguous','check_qty','non_tube','check_product');
COMMENT ON VIEW analytics.order_events IS 'Only dated events. Period quantities without actual ship dates stay in period_reports.';
GRANT SELECT ON analytics.order_profile,analytics.order_events TO mis_reader;
COMMIT;
