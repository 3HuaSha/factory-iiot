'use strict';
// viva-api: the machine-data endpoints of the old MachineMeter API, served from the
// viva summary tables in the ThingsBoard database. Same paths, parameters and fields,
// so the kanban dashboard and Carbon only change the base URL. Read-only.
//
// Settings (environment): PORT (8080), PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD.
// Every query runs in a read-only transaction (default_transaction_read_only).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 8080;
const pool = new Pool({
  max: Number(process.env.PG_POOL_SIZE) || 5,
  options: '-c default_transaction_read_only=on -c statement_timeout=30000'
});

const sql = {};
for (const file of fs.readdirSync(path.join(__dirname, 'sql'))) {
  if (file.endsWith('.sql')) sql[file.slice(0, -4)] = fs.readFileSync(path.join(__dirname, 'sql', file), 'utf8');
}

// `@name` in the SQL files → $1, $2 … in the order given.
function prepare(name, params) {
  let text = sql[name];
  if (!text) throw new Error(`missing sql/${name}.sql`);
  params.forEach((param, i) => {
    text = text.replaceAll(`@${param}`, `$${i + 1}`);
  });
  return text;
}

async function run(name, params = [], values = []) {
  const result = await pool.query(prepare(name, params), values);
  return result.rows;
}

class BadRequest extends Error {}

const routes = {
  '/api/postgres/machine/getPostgresRemaining': () => run('GetRemaining'),
  '/api/postgres/machine/getPostgresMachineCurrentStatus': () => run('GetMachineCurrentStatus'),
  '/api/postgres/machine/getPostgresCurrentBoardStatus': () => run('GetCurrentBoardStatus'),
  '/api/postgres/machine/getMachineStatusLog': (q) => run('GetMachineStatusLog', ['machine'], [q.get('machine')]),
  '/api/postgres/machine/getFirstIdlingTime': (q) => {
    let machines = [];
    try {
      machines = q.get('machinePlaceholders') ? JSON.parse(q.get('machinePlaceholders')) : [];
    } catch {
      machines = null;
    }
    if (!Array.isArray(machines) || machines.length === 0) throw new BadRequest('Invalid machines array');
    return run('GetFirstIdlingTime', ['machinePlaceholders'], [machines.map(String)]);
  },
  '/api/postgres/machine/getTodayMeterByMachine': (q) =>
    run('GetTodayMeterByMachine', ['shift', 'date', 'machine'], [q.get('shift'), q.get('date'), q.get('machine')]),
  '/api/postgres/machine/getMeterByDivisionShiftAndDate': (q) =>
    run(
      'GetMeterByDivisionShiftAndDate',
      ['shift', 'date', 'machinedivision'],
      [q.get('shift'), q.get('date'), q.get('machinedivision')]
    ),
  '/api/postgres/machine/getMeterByDate': (q) => run('GetMeterByDate', ['date'], [q.get('date')]),
  '/api/postgres/machine/getIndexHistoricRecord': (q) => run('GetIndexHistoricRecord', ['index'], [q.get('index')]),
  '/health': async () => {
    const [row] = await pool
      .query('select max(finished_at) as last_summary from viva.run_log where error is null')
      .then((r) => r.rows);
    return { ok: true, lastSummary: row?.last_summary ?? null };
  }
};

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    // The kanban dashboard calls this from the browser.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*'
  });
  res.end(status === 204 ? undefined : json);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, null);
  const url = new URL(req.url, 'http://localhost');
  const handler = routes[url.pathname];
  if (req.method !== 'GET' || !handler) return send(res, 404, { message: 'Not found' });
  try {
    send(res, 200, await handler(url.searchParams));
  } catch (error) {
    if (error instanceof BadRequest) return send(res, 400, { message: error.message });
    console.error(new Date().toISOString(), url.pathname, error.message);
    send(res, 500, { message: error.message });
  }
});

server.listen(PORT, () => console.log(`viva-api listening on ${PORT}`));
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => pool.end().then(() => process.exit(0))));
}
