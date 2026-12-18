#!/bin/bash
# docker-compose 的 summary 服务：建好 viva 汇总表，然后定时把 ThingsBoard 的原始遥测汇总进去。
set -u
interval="${SUMMARY_INTERVAL_SECONDS:-300}"

# 全新安装时要等 ThingsBoard 建完表。
until psql -qAtc "select 1 from key_dictionary limit 1" >/dev/null 2>&1; do
  echo "$(date -u +%FT%TZ) waiting for ThingsBoard tables"
  sleep 30
done

until psql -v ON_ERROR_STOP=1 -q -f /summary/schema.sql; do
  echo "$(date -u +%FT%TZ) schema.sql failed, retrying in 60 s"
  sleep 60
done
echo "$(date -u +%FT%TZ) viva schema ready, summarizing every ${interval}s"

# 板子的标签跟着绑定的机台走（共享属性 machine），这样告警和列表显示机台名。
# 看板里的绑定组件会直接改标签；这里补上规则链自动认领的板子。
sync_labels="update device d set label = s.machine
  from (select b.id, coalesce((select a.str_v from attribute_kv a
          where a.entity_id = b.id and a.attribute_type = 3
            and a.attribute_key = (select key_id from key_dictionary where key = 'machine')), '') as machine
        from device b where b.name like 'VB-%') s
  where d.id = s.id and coalesce(d.label, '') <> s.machine"

while true; do
  psql -qAt -c "$sync_labels" >/dev/null || echo "$(date -u +%FT%TZ) label sync failed"
  psql -qAt -c "call viva.summarize()" \
       -c "select 'summarized ' || coalesce(samples, 0) || ' reports' || coalesce(', error: ' || error, '') from viva.run_log order by id desc limit 1" \
    || echo "$(date -u +%FT%TZ) summarize call failed"
  sleep "$interval"
done
