-- viva-api of "MachineMeter"."IndexRemaining":
-- one row per order index from the viva summary tables.
-- total = the quantity scanned with the order (latest scan), produced = pieces so far.
WITH produced AS (
    SELECT index_,
        sum(pieces) AS produced,
        min(first_at) AS first_updated_time,
        max(last_at) AS last_updated_time,
        string_agg(DISTINCT machine, ', ') AS machines
    FROM viva.shift_production
    WHERE index_ <> ''
    GROUP BY index_
),
scanned AS (
    SELECT DISTINCT ON (index_) index_,
        CASE WHEN qty ~ '^\s*[0-9]+\s*$' THEN trim(qty)::int END AS total
    FROM viva.order_change
    ORDER BY index_, at DESC
)
SELECT p.index_,
    s.total,
    (s.total - p.produced)::int AS remaining,
    p.produced::int AS produced,
    p.first_updated_time,
    p.last_updated_time,
    p.machines
FROM produced p
LEFT JOIN scanned s ON s.index_ = p.index_
ORDER BY p.last_updated_time DESC, p.index_ ASC
LIMIT 1000;
