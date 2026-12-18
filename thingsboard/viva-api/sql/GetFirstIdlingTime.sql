-- viva-api of "MachineMeter"."LastMachineStatus":
-- each machine's current status and when it started.
SELECT DISTINCT ON (machine)
    machine,
    status AS machine_status,
    at AS datetime_
FROM viva.status_change
WHERE machine = ANY(@machinePlaceholders)
ORDER BY machine DESC, at DESC;
