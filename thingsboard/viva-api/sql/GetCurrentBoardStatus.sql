-- viva-api of "MachineMeter"."BoardStatus":
-- each machine's last board activity (ThingsBoard lastActivityTime, live), or the
-- last summarized report when the attribute is missing. Machine = device label.
WITH activity AS (
    SELECT upper(trim(d.label)) AS machine,
        max(to_timestamp(a.long_v / 1000.0)) AS datetime_
    FROM device d
    JOIN attribute_kv a ON a.entity_id = d.id
        AND a.attribute_type = 2
        AND a.attribute_key = (SELECT key_id FROM key_dictionary WHERE key = 'lastActivityTime')
    WHERE d.name LIKE 'VB-%' AND coalesce(trim(d.label), '') <> ''
    GROUP BY 1
)
SELECT coalesce(a.machine, m.machine) AS machine,
    greatest(a.datetime_, m.last_at) AS datetime_
FROM activity a
FULL JOIN viva.machine_state m ON m.machine = a.machine;
