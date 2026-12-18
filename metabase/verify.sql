SELECT json_build_object(
 'files',(SELECT count(*) FROM mis_raw.source_file),'batches',(SELECT count(*) FROM mis_raw.batch),
 'detail',(SELECT count(*) FROM mis.detail),'control',(SELECT count(*) FROM mis.control),
 'review',(SELECT count(*) FROM analytics.review_needed),
 'published_goods',(SELECT json_object_agg(kind,q) FROM (SELECT kind,sum(good_qty) q FROM analytics.production_detail GROUP BY kind) x),
 'inventory',(SELECT sum(available_qty) FROM analytics.fg_inventory),
 'inspection_records',(SELECT count(*) FROM analytics.qc_inspection),
 'scans',(SELECT count(*) FROM analytics.pallet_event WHERE kind='scan'),
 'packing_qty',(SELECT sum(packed_qty) FROM analytics.cap_pack),
 'orders',(SELECT count(*) FROM analytics.schedule),
 'active_jobs',(SELECT count(*) FROM analytics.active_jobs));
