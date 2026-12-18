-- viva-api of "MachineMeter"."MachineStatusChanges".
SELECT machine, at AS datetime_, status AS machine_status
FROM viva.status_change
WHERE machine = @machine
    AND pg_input_is_valid(status, 'numeric')
ORDER BY at DESC
LIMIT 100;
