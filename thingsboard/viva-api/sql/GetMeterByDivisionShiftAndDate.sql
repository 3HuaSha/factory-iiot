-- viva-api: same columns as "MachineMeter"."Meter",
-- built from the viva summary tables in the ThingsBoard database (read-only).
-- Shift 3 (00:00-08:00) belongs to the production day that started the evening
-- before, like MachineMeter: date_ = viva shift_date - 1 for shift 3.
WITH src AS (
    SELECT s.*,
        CASE WHEN s.shift = 3 THEN s.shift_date - 1 ELSE s.shift_date END AS prod_date
    FROM viva.shift_production s
    WHERE s.shift = @shift::int
      AND s.shift_date = CASE WHEN @shift::int = 3 THEN @date::date + 1 ELSE @date::date END
),
rows_ AS (
    SELECT
        substring(s.machine from '^[A-Za-z]+') AS machine_division,
        s.machine,
        NULLIF(substring(s.machine from '[0-9]+'), '')::int AS machine_num,
        NULLIF(s.index_, '') AS index_,
        -- local midnight of the production day, like MachineMeter (e.g. 05:00Z in winter)
        (s.prod_date::timestamp AT TIME ZONE coalesce(
            (SELECT value FROM viva.settings WHERE name = 'time_zone'), 'America/New_York')) AS date_,
        s.first_at AS datetime_,
        s.shift::int AS shift_,
        s.meter_first::text AS start_meter,
        s.meter_last::text AS end_meter,
        CASE WHEN s.cycle_time_count > 0
            THEN round((s.cycle_time_sum / s.cycle_time_count)::numeric, 2)::float8 END AS cycle_time,
        s.shots::int AS count_,
        s.cavity AS cavities,
        s.pieces::int AS quantity,
        (SELECT c.status FROM viva.status_change c
          WHERE c.machine = s.machine AND c.at <= s.last_at
          ORDER BY c.at DESC LIMIT 1) AS machine_status,
        s.last_at AS last_updated_time,
        t.total,
        (t.total - (SELECT COALESCE(sum(p.pieces), 0) FROM viva.shift_production p
                     WHERE p.index_ = s.index_))::int AS remaining,
        0 AS revision,
        (SELECT max(o.at) FROM viva.order_change o
          WHERE o.machine = s.machine AND o.index_ = s.index_ AND o.at <= s.last_at) AS scanned_since,
        (s.index_ = '') AS qr_missing
    FROM src s
    LEFT JOIN LATERAL (
        SELECT CASE WHEN o.qty ~ '^\s*[0-9]+\s*$' THEN trim(o.qty)::int END AS total
        FROM viva.order_change o
        WHERE o.machine = s.machine AND o.index_ = s.index_
        ORDER BY o.at DESC LIMIT 1
    ) t ON true
)
SELECT * FROM rows_ WHERE machine_division = @machinedivision
ORDER BY
    shift_ ASC,
    machine_division DESC,
    machine_num ASC,
    CASE
        WHEN machine IS NOT NULL
             AND RIGHT(machine, 1) !~ '^[0-9]$'
        THEN RIGHT(machine, 1)
        ELSE ''
    END ASC;
