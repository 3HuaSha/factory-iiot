-- MIS production only. A date selects a common export period, never an inventory snapshot.
BEGIN;
DO $$ BEGIN IF current_database()<>'vhcmis' OR current_user<>'mis_owner' OR inet_server_port()<>55432 THEN RAISE EXCEPTION 'Wrong database'; END IF; END $$;
CREATE OR REPLACE VIEW analytics.pair_shifts AS
WITH records AS (
 SELECT b.period_start,b.period_end,d.business_day,d.release_no,d.kind,d.machine,d.shift_no,d.rn AS source_row,d.qty AS good_qty,
 CASE WHEN r.raw->>'Finished' ~ '^[0-9]+$' THEN (r.raw->>'Finished')::bigint END AS before_qty,
 CASE WHEN r.raw->>'Target' ~ '^[0-9]+$' THEN (r.raw->>'Target')::bigint END AS target_qty,
 trim(r.raw->>'ProductName') AS product_name
 FROM mis.current_day d JOIN mis_raw.batch b ON b.id=d.bid JOIN mis_raw.source_row r USING(bid,tab,rn)
 WHERE (d.kind='cap_meter' OR (d.kind='tube' AND d.machine ~* '^T[0-9]')) AND nullif(d.release_no,'') IS NOT NULL
 AND d.business_day BETWEEN b.period_start AND b.period_end
), seq AS (
 SELECT *,row_number() OVER w AS pos,lag(before_qty+good_qty) OVER w AS prev_after,
 count(*) OVER(PARTITION BY period_start,period_end,kind,release_no,business_day,shift_no) AS shift_rows
 FROM records WINDOW w AS (PARTITION BY period_start,period_end,kind,release_no ORDER BY business_day,shift_no,source_row)
)
SELECT *, CASE WHEN shift_rows<>1 THEN '同班多行' WHEN before_qty IS NULL AND pos=1 AND good_qty>=0 AND good_qty=lead(before_qty) OVER w2 THEN '次班验证首班' WHEN before_qty IS NULL THEN '缺班前累计'
 WHEN good_qty IS NULL OR good_qty<0 THEN '核对良品数' WHEN pos=1 THEN '首条记录'
 WHEN prev_after IS NULL AND pos=2 AND lag(good_qty) OVER w2=before_qty THEN '衔接一致' WHEN prev_after IS NULL THEN '上班缺累计' WHEN prev_after<>before_qty THEN '累计不连续' ELSE '衔接一致' END AS check_note
FROM seq WINDOW w2 AS (PARTITION BY period_start,period_end,kind,release_no ORDER BY pos);
CREATE OR REPLACE VIEW analytics.pair_progress AS
WITH by_job AS (
 SELECT period_start,period_end,release_no,kind, sum(good_qty)::bigint AS produced,
 string_agg(DISTINCT machine,', ' ORDER BY machine) AS machines,max(business_day) AS last_day,
 max(target_qty) AS target_qty, (array_agg(before_qty+good_qty ORDER BY pos DESC))[1] AS after_qty,
 bool_and(check_note IN ('首条记录','衔接一致','次班验证首班')) AND count(*)>1 AND min(target_qty)=max(target_qty)
 AND count(target_qty)=count(*) AND min(target_qty)>0 AND bool_and(shift_no IN ('1','2','3')) AS verified
 FROM analytics.pair_shifts GROUP BY 1,2,3,4
), pairs AS (
 SELECT period_start,period_end,release_no,t.machines AS tube_lines,c.machines AS cap_lines,
 t.produced AS tube_qty,c.produced AS cap_qty,t.last_day AS tube_day,c.last_day AS cap_day,
 t.target_qty AS tube_target,c.target_qty AS cap_target,
 CASE WHEN t.verified THEN t.after_qty END AS tube_total,CASE WHEN c.verified THEN c.after_qty END AS cap_total,
 CASE WHEN t.kind IS NULL THEN '仅盖子日报' WHEN c.kind IS NULL THEN '仅软管日报'
 WHEN t.verified IS NOT TRUE OR c.verified IS NOT TRUE THEN '累计待核对'
 WHEN t.target_qty IS DISTINCT FROM c.target_qty THEN '目标不一致'
 WHEN c.after_qty<t.after_qty THEN '盖子累计较少' WHEN c.after_qty=t.after_qty THEN '两边累计相同' ELSE '盖子累计较多' END AS result
 FROM (SELECT * FROM by_job WHERE kind='tube') t FULL JOIN (SELECT * FROM by_job WHERE kind='cap_meter') c USING(period_start,period_end,release_no)
)
SELECT *,CASE WHEN result IN ('盖子累计较少','两边累计相同','盖子累计较多') THEN cap_total-tube_total END AS delta,
 CASE WHEN tube_total IS NOT NULL THEN greatest(tube_target-tube_total,0) END AS tube_left,
 CASE WHEN cap_total IS NOT NULL THEN greatest(cap_target-cap_total,0) END AS cap_left FROM pairs;
COMMENT ON VIEW analytics.pair_progress IS '同一导出期间和完整工单号。累计按最后班次 Finished 加当班良品推算，要求逐班衔接。差额不表示库存或缺盖量。';
GRANT SELECT ON analytics.pair_shifts,analytics.pair_progress TO mis_reader;
COMMIT;
