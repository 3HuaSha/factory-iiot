-- Same-day cap requirements. Refreshes with the imported batches.
BEGIN;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE OR REPLACE VIEW analytics.cap_alert_sources AS
WITH days AS (
 SELECT period_end AS as_of,max(observed) FILTER(WHERE kind='jobs') AS jobs_at,
 max(observed) FILTER(WHERE kind='cap_stock') AS stock_at,max(observed) FILTER(WHERE kind='schedule') AS plan_at,
 count(DISTINCT kind)=3 AS ready
 FROM mis_raw.batch WHERE kind IN ('jobs','cap_stock','schedule') AND detail>0 GROUP BY period_end
)
SELECT *,max(as_of) FILTER(WHERE ready) OVER(ORDER BY as_of ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_day
FROM days;

CREATE OR REPLACE VIEW analytics.cap_alerts AS
WITH scope AS MATERIALIZED (
 SELECT h.*,d.previous_day, (c.attrs->>'used3')::bigint AS used3,
 CASE WHEN h.result IN ('short','enough') AND
 (h.on_hand IS NULL OR h.cap_in IS NULL OR h.cap_used IS NULL OR h.target_qty IS NULL OR h.remaining_qty IS NULL
 OR h.target_qty<=0 OR h.cap_in<0 OR h.cap_used<0) THEN 'check_balance' ELSE h.result END AS code
 FROM analytics.cap_balance_history h JOIN analytics.cap_alert_sources d USING(as_of)
 LEFT JOIN mis.assembly_source c ON c.kind='cap_stock' AND c.n=1 AND c.as_of=h.as_of AND c.release_no=h.release_no
 WHERE d.ready AND h.job_time IS NOT NULL AND h.machine ~* '^T[0-9]' AND h.diameter ~* '^D[0-9]'
), classified AS MATERIALIZED (
 SELECT as_of,release_no,order_no,customer,job_time,stock_time,plan_time,machine,diameter,product_name,cap_style,cap_color,
 target_qty,produced_qty,remaining_qty,cap_in,cap_used,used3,on_hand,last_movement,previous_day,code,
 CASE WHEN code='check_balance' THEN '收发或目标异常' ELSE verdict END AS reason,
 CASE WHEN code IN ('short','enough') THEN estimated_surplus END AS balance,
 CASE WHEN code IN ('short','enough') THEN coverage_pct END AS coverage_pct,
 CASE WHEN code IN ('short','enough') THEN greatest(0,-estimated_surplus) END AS shortage_qty,
 (code='short')::int AS short_flag,(code='enough')::int AS covered_flag,(code='complete')::int AS complete_flag,
 (code NOT IN ('short','enough','complete'))::int AS review_flag,
 CASE code WHEN 'short' THEN '仓库核实实存和在途，再安排补盖' WHEN 'enough' THEN '核实是否已被其他工单占用'
 WHEN 'complete' THEN '已达在产目标，核对结余' WHEN 'no_stock' THEN '仓库查同号库存及期初数'
 WHEN 'negative' THEN '仓库盘点并补核期初和入库'
 WHEN 'no_movement' THEN '仓库确认期初和收发是否漏记'
 WHEN 'check_plan' THEN '计划员补核排产、管长和盖型'
 WHEN 'ambiguous' THEN '核对同号多行及工单后缀'
 WHEN 'check_product' THEN '计划员确认是否为单盖工单'
 WHEN 'check_qty' THEN '生产核对目标、累计量及备注'
 ELSE '核对目标、期初和收发余额' END AS next_step
 FROM scope
), compared AS (
 SELECT a.*,p.reason AS prior_reason,p.shortage_qty AS prior_shortage,p.code AS prior_code,
 p.release_no IS NOT NULL AND a.cap_style IS NOT DISTINCT FROM p.cap_style AND a.cap_color IS NOT DISTINCT FROM p.cap_color
 AND a.diameter IS NOT DISTINCT FROM p.diameter AND a.order_no IS NOT DISTINCT FROM p.order_no AND a.target_qty IS NOT DISTINCT FROM p.target_qty AS compatible
 FROM classified a LEFT JOIN classified p ON p.as_of=a.previous_day AND p.release_no=a.release_no
)
SELECT *,CASE WHEN compatible THEN shortage_qty-prior_shortage END AS change_qty,
 CASE WHEN previous_day IS NULL THEN '无上期' WHEN prior_code IS NULL THEN '上期无此单'
 WHEN NOT compatible THEN '规格或目标有变' WHEN review_flag=1 THEN '本期待核实'
 WHEN code='complete' THEN '已达目标' WHEN prior_shortage IS NULL THEN '上期不可比'
 WHEN prior_code='short' AND code='enough' THEN '转为够用'
 WHEN prior_code='enough' AND code='short' THEN '转为缺盖'
 WHEN shortage_qty>prior_shortage THEN '缺口扩大' WHEN shortage_qty<prior_shortage THEN '缺口缩小'
 ELSE '缺口不变' END AS change_label
FROM compared;
COMMENT ON VIEW analytics.cap_alerts IS '按同日、完整工单号核对，一管一盖。仅比较同规格同目标的相邻齐表日。按单日取数，缺口只累加正数。';
GRANT SELECT ON analytics.cap_alert_sources,analytics.cap_alerts TO mis_reader;
COMMIT;
