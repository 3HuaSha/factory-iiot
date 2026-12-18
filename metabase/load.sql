INSERT INTO mis_raw.batch
(id,kind,product,period_start,period_end,observed,detail,controls,age_rows,layout_rows,checks)
SELECT DISTINCT ON (j->>'id') j->>'id',j->>'kind',j->>'product',(j->>'begin')::date,(j->>'end')::date,(j->>'observed')::timestamp,
 (j->>'detail')::int,(j->>'control')::int,(j->>'age')::int,(j->>'layout')::int,j->'checks'
 FROM meta ORDER BY j->>'id',j->>'observed' ON CONFLICT DO NOTHING;
INSERT INTO mis_raw.source_file(file_sha,filename,observed,bid)
 SELECT j->>'file_sha',j->>'filename',(j->>'observed')::timestamp,j->>'id' FROM meta ON CONFLICT DO NOTHING;
-- The first export's row numbers are retained even if a later copy is sorted differently.
CREATE TEMP TABLE added ON COMMIT DROP AS
 SELECT i.j->>'bid' AS bid,i.j->>'tab' AS tab,(i.j->>'rn')::integer AS rn,i.j->>'role' AS row_role,
 i.j->'raw' AS raw,i.j->'f' AS f
 FROM incoming i WHERE NOT EXISTS(SELECT FROM mis_raw.source_row x WHERE x.bid=i.j->>'bid');
INSERT INTO mis_raw.source_row SELECT bid,tab,rn,row_role,raw FROM added;
INSERT INTO mis.detail
 SELECT a.bid,a.tab,a.rn,b.kind,b.product,(f->>'day')::date,f->>'release',f->>'machine',f->>'mold',f->>'shift',
 (f->>'qty')::bigint,(f->>'meter')::bigint,f->>'barcode',f->>'customer',f->>'status',f->>'diameter',f
 FROM added a JOIN mis_raw.batch b ON b.id=a.bid WHERE a.row_role='detail';
INSERT INTO mis.control SELECT bid,tab,rn,f FROM added WHERE row_role='control';
INSERT INTO mis.day_version(kind,business_day,bid,signature,records)
 SELECT d.kind,d.business_day,d.bid,md5(string_agg(md5(r.tab||r.raw::text),'' ORDER BY md5(r.tab||r.raw::text))),count(*)
 FROM mis.detail d JOIN mis_raw.source_row r USING (bid,tab,rn)
 WHERE d.kind IN ('tube','ink','cap_meter','cap_pack','scan','cancel','qc') AND d.bid IN(SELECT bid FROM added)
 GROUP BY d.kind,d.business_day,d.bid ON CONFLICT DO NOTHING;
WITH chosen AS (
 SELECT DISTINCT ON (v.kind,v.business_day) v.kind,v.business_day,v.bid
 FROM mis.day_version v JOIN mis_raw.batch b ON b.id=v.bid
 WHERE NOT EXISTS(SELECT FROM mis.day_version o WHERE o.kind=v.kind AND o.business_day=v.business_day AND o.selected)
 ORDER BY v.kind,v.business_day,b.observed DESC,b.id)
UPDATE mis.day_version v SET selected=true FROM chosen c WHERE (v.kind,v.business_day,v.bid)=(c.kind,c.business_day,c.bid);
DO $$ BEGIN
 IF EXISTS(SELECT FROM mis_raw.batch b WHERE b.id IN (SELECT j->>'id' FROM meta)
 AND (b.detail<>(SELECT count(*) FROM mis.detail d WHERE d.bid=b.id) OR b.controls<>(SELECT count(*) FROM mis.control c WHERE c.bid=b.id)))
 THEN RAISE EXCEPTION 'Batch reconciliation failed'; END IF;
END $$;
