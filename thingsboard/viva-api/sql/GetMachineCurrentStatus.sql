-- viva-api: machines with data in the current
-- shift, counted by their latest status (viva.machine_state). Shift times are local
-- (viva.settings time_zone): 1 = 08-16, 2 = 16-24, 3 = 00-08.
WITH local_now AS (
    SELECT now() AT TIME ZONE coalesce(
        (SELECT value FROM viva.settings WHERE name = 'time_zone'), 'America/New_York') AS t,
        coalesce((SELECT value FROM viva.settings WHERE name = 'time_zone'), 'America/New_York') AS tz
),
shift_start AS (
    SELECT (date_trunc('day', t) + CASE
                WHEN t::time >= TIME '16:00' THEN INTERVAL '16 hours'
                WHEN t::time >= TIME '08:00' THEN INTERVAL '8 hours'
                ELSE INTERVAL '0 hours' END) AT TIME ZONE tz AS at
    FROM local_now
),
latest_machine_readings AS (
    SELECT substring(m.machine from '^[A-Za-z]+') AS machine_division,
        m.status AS machine_status
    FROM viva.machine_state m, shift_start s
    WHERE m.last_at >= s.at
)
SELECT
    COUNT(*) FILTER (WHERE machine_status = '1') AS online_,
    COUNT(*) FILTER (WHERE machine_status = '0') AS idle,
    COUNT(*) FILTER (WHERE machine_status = '2' or machine_status = '3') AS stop_,
    COUNT(*) FILTER (WHERE machine_status = '4') AS poweroff,

    COUNT(*) FILTER (WHERE machine_status = '1' AND machine_division = 'C') AS c_online_,
    COUNT(*) FILTER (WHERE machine_status = '0' AND machine_division = 'C') AS c_idle,
    COUNT(*) FILTER (WHERE (machine_status = '2' or machine_status = '3') AND machine_division = 'C') AS c_stop_,
    COUNT(*) FILTER (WHERE machine_status = '4' AND machine_division = 'C') AS c_poweroff,

    COUNT(*) FILTER (WHERE machine_status = '1' AND machine_division = 'T') AS t_online_,
    COUNT(*) FILTER (WHERE machine_status = '0' AND machine_division = 'T') AS t_idle,
    COUNT(*) FILTER (WHERE (machine_status = '2' or machine_status = '3') AND machine_division = 'T') AS t_stop_,
    COUNT(*) FILTER (WHERE machine_status = '4' AND machine_division = 'T') AS t_poweroff,

    COUNT(*) FILTER (WHERE machine_status = '1' AND machine_division = 'CM') AS cm_online_,
    COUNT(*) FILTER (WHERE machine_status = '0' AND machine_division = 'CM') AS cm_idle,
    COUNT(*) FILTER (WHERE (machine_status = '2' or machine_status = '3') AND machine_division = 'CM') AS cm_stop_,
    COUNT(*) FILTER (WHERE machine_status = '4' AND machine_division = 'CM') AS cm_poweroff,

    COUNT(*) FILTER (WHERE machine_status = '1' AND machine_division = 'SH') AS sh_online_,
    COUNT(*) FILTER (WHERE machine_status = '0' AND machine_division = 'SH') AS sh_idle,
    COUNT(*) FILTER (WHERE (machine_status = '2' or machine_status = '3') AND machine_division = 'SH') AS sh_stop_,
    COUNT(*) FILTER (WHERE machine_status = '4' AND machine_division = 'SH') AS sh_poweroff,

    COUNT(*) FILTER (WHERE machine_status = '1' AND machine_division = 'FM') AS fm_online_,
    COUNT(*) FILTER (WHERE machine_status = '0' AND machine_division = 'FM') AS fm_idle,
    COUNT(*) FILTER (WHERE (machine_status = '2' or machine_status = '3') AND machine_division = 'FM') AS fm_stop_,
    COUNT(*) FILTER (WHERE machine_status = '4' AND machine_division = 'FM') AS fm_poweroff,

    COUNT(*) FILTER (WHERE machine_division = 'C') AS c_totalmachines,
    COUNT(*) FILTER (WHERE machine_division = 'T') AS t_totalmachines,
    COUNT(*) FILTER (WHERE machine_division = 'CM') AS cm_totalmachines,
    COUNT(*) FILTER (WHERE machine_division = 'SH') AS sh_totalmachines,
    COUNT(*) FILTER (WHERE machine_division = 'FM') AS fm_totalmachines,

    COUNT(*) AS totalmachines
FROM latest_machine_readings;