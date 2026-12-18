# ThingsBoard (VIVA factory boards)



ThingsBoard CE runs from the **official Docker image** (`thingsboard/tb-node:4.3.1.8`) with PostgreSQL. VIVA's own configuration is imported on top of it. This repository has no ThingsBoard source code and nothing to compile.

The production instance runs on the factory server `172.21.83.28` from `C:\Users\User1\thingsboard`, which holds the same files as this branch plus `.env`.

| What | Where |
|---|---|
| Docker deployment | `docker-compose.yml`, `.env.example`, `docker/` |
| Long-term summary tables (`viva` schema) | `summary/` |
| VIVA configuration: device profile, alarms, rule chains, dashboards, widgets, notification rule, machine list | `config/` |
| Re-export configuration from the old Windows-native instance | `export-config.ps1` |
| Windows-native deployment scripts (no Docker) | `start.cmd`, `stop.cmd`, `status.cmd`, etc. |

| Port | Service |
|---|---|
| 8086 | ThingsBoard web UI |
| 1886 | ThingsBoard MQTT (boards connect here) |

## Docker deployment

You need a computer or server with Docker (including Docker Compose) and a **fixed IP address**. The board firmware has the ThingsBoard address (`thingsBoardHost`) and MQTT port 1886 built in.

```bash
git clone <this repo>
cd factory-iiot/thingsboard
cp .env.example .env          # set POSTGRES_PASSWORD
```

Then choose one:

**A. New empty database** (then import the VIVA configuration as described below)

```bash
docker compose up -d postgres
docker compose run --rm -e INSTALL_TB=true -e LOAD_DEMO=false thingsboard   # create tables, once only
docker compose up -d
```

**B. Restore an existing database** (devices, machines, dashboards, OTA packages and history all come along)

1. Make a PostgreSQL dump of the running instance (`backup.ps1` on the old Windows-native instance, or `pg_dump -Fc` from the `postgres` container).
2. Copy it to `restore/thingsboard.dump` on the new machine. **Do not commit it**: it contains device credentials and user accounts.
3. Run `docker compose up -d`. PostgreSQL restores the dump automatically on first start. Do not run `INSTALL_TB` afterwards.

The image version must match the ThingsBoard version of the dump (currently 4.3.1.8, see `TB_VERSION` in `.env`).

Raw telemetry is kept for 7 days; ThingsBoard deletes older data every day. The latest value of each key is not affected. To change this, set `TB_TELEMETRY_TTL_SECONDS` in `.env` (seconds, 0 = keep forever) and run `docker compose up -d`.

Anything that must be kept for good belongs in an attribute, not telemetry. The maintenance log on the board detail page (`viva.maintenance_log_v1`) therefore stores its entries in the server attribute `maintenance_log` of each board.

Open `http://<server IP>:8086` once it is running. The first start takes a minute or two.

- Option A: the default account is the publicly known `sysadmin@thingsboard.org` / `sysadmin`. Change the password right after logging in, then create a tenant and a tenant administrator.
- Option B: accounts are the same as on the old instance.

Common commands:

```bash
docker compose ps                    # status
docker compose logs -f thingsboard   # logs
docker compose down                  # stop (data stays in Docker volumes)
docker compose down -v               # stop and DELETE all data, be careful
```

### Long-term summary tables (`viva` schema)

The `summary` service computes the data that needs to be kept long term from raw telemetry every 5 minutes. It stores it in the `viva` schema of the same database and keeps it forever (roughly a few hundred MB per year for 90 machines):

| Table / view | Contents |
|---|---|
| `viva.shift_production` (view `viva.shift_production_v` adds average cycle time) | One row per machine, shift and work order: shots (C307 increase), estimated output (shots × cavities), cycle time, number of reports |
| `viva.hourly_production` | Shots and output per machine per hour |
| `viva.status_change` (view `viva.status_period` adds durations) | Every change of machine status (A73) |
| `viva.order_change` | Every change of work order (scanned `index`), with quantity and cavities |
| `viva.run_log` | Time, rows processed and errors of each summary run, kept 30 days |

- Shifts: 1 = 08:00–16:00, 2 = 16:00–24:00, 3 = 00:00–08:00, in the `time_zone` set in `viva.settings` (default `America/New_York`).
- The shot counter wrapping at 65535, occasional bad reads and resets are all handled. If a board cannot read the counter for a while, the increase after it recovers counts towards the hour and shift in which it recovered.
- The summary only reads raw telemetry, which is kept for 7 days, so stopping `summary` for more than 7 days leaves a gap. Check `docker compose logs summary` or `viva.run_log`.
- The table definitions are in `summary/schema.sql` and can be run repeatedly. Settings live in `viva.settings` and take effect on the next run.
- The same loop also copies each board's shared attribute `machine` into the device label, so alarms and lists show the machine name.

### Machine data API viva-api (port 8088)

Replaces the 9 machine-data endpoints of the old MachineMeter API with the same paths, parameters and fields, read-only from the `viva` summary tables above. The kanban dashboard and Carbon only change the meter base URL to `http://<server IP>:8088`. Endpoints, under `/api/postgres/machine/`: `getPostgresRemaining`, `getPostgresMachineCurrentStatus`, `getPostgresCurrentBoardStatus`, `getMachineStatusLog`, `getFirstIdlingTime`, `getTodayMeterByMachine`, `getMeterByDivisionShiftAndDate`, `getMeterByDate`, `getIndexHistoricRecord`; plus `/health`.

- `date` is the production day: the night shift (shift 3, 00:00-08:00) counts on the day before, as in MachineMeter.
- Machine status comes from the summary, so it lags by up to `SUMMARY_INTERVAL_SECONDS` (default 5 minutes).
- Chats, RFID, manual capping and MIS are not here; they stay in the old MachineMeter API.

## Importing the VIVA configuration (new empty database)

Everything in `config/` was exported from the production instance. Device profile provisioning keys are replaced with `CHANGE_ME_...` placeholders.

Log in as tenant administrator and import in this order:

1. **Widgets**: Resources → Widgets library → Widgets → `+` → Import widget → each file in `config/widgets/` (except `bundles.json`). `bundles.json` lists which widgets belong to which widget bundle; recreate the bundles by hand if you need them.
2. **Rule chain**: Rule chains → `+` → Import rule chain → `config/rule-chain-viva-claim.json` → Save.
3. **Device profile**: Device profiles → `+` → Import device profile → `config/device-profile-viva.json`. Then edit it:
   - Under device provisioning, enter the provision key and secret. They must match `tbProvisionKey` / `tbProvisionSecret` in the board firmware.
   - Set the default rule chain to "VIVA 板子自动认领" (VIVA board auto-claim).
4. **Alarms and calculated fields**: on the device profile, open Calculated fields and add each entry from `config/calculated-fields-viva.json` (6 alarms and 2 scripts: offline, cannot read machine, network or upload problem, weak signal, machine powered off, bad readings, offline reason, producing before disconnect).
5. **Machine assets**: Assets → `+` → Import assets → `config/assets-machines.csv`.
   - Map the `name`, `type` and `label` columns to name, type and label.
   - Map all other columns to server attributes. The rule chain uses them to claim a board for a machine by IP.
6. **Dashboards**: Dashboards → `+` → Import dashboard → `config/dashboard-viva-boards.json` and `config/dashboard-viva-floor-map.json`.
7. **Root rule chain** (optional): `config/rule-chain-root.json` is the production root rule chain, which also keeps the board online state up to date. Compare it with the new instance's root chain and apply the changes by hand.
8. **Notification rule**: `config/notification-rule-new-alarm.json` is the "New alarm" rule and its template. It notifies for 板子离线 (board offline), 读不到机器 (cannot read machine) and 网络或上传异常 (network or upload problem). The notification is sent as soon as the alarm is created; the alarms themselves already wait (a board counts as offline after 15 minutes without data, longer than the 10 minutes after which a board restarts itself, set by the "离线判定 15 分钟" node of the claim rule chain as `inactivityTimeout` = 900000). Recreate it under Notification center → Rules; recipient groups have different IDs on a new instance.

Notes:

- The widget, calculated field and notification files were exported directly from the database in the shape ThingsBoard uses for import. They have not been test-imported into a fresh instance yet.
- OTA firmware packages are not in the repository. Upload the application `.ino.bin` under OTA updates when needed (title `VIVA-C3` / `VIVA-S3`, version equal to the firmware's `thingsBoardFirmwareVersion`, SHA-256 checksum).
- Boards use `VB-` + factory MAC as the device name. A device is created automatically the first time a board connects; nothing has to be added by hand.
- The "New alarm" rule has no delay (`recipientsConfig.escalationTable` key `"0"`). Do not add one: the alarms already wait 10–15 minutes.

## Security

- `.env`, `restore/*.dump`, database data and `*.bak` files never go into the repository.
- Change all default passwords before opening the web UI to the network.

## Windows-native deployment (no Docker)

This is how ThingsBoard first ran on a laptop. The scripts are kept as a fallback; that instance is stopped. Install folder: `Documents\Codex\thingsboard-local` on the computer that runs ThingsBoard. Program files, Java, PostgreSQL, the database, backups, logs and the `private` credentials are not in the repository.

1. Download the three official packages listed in `downloads-manifest.json`, check their SHA-256, and unpack them into `application\thingsboard`, `runtime\java` and `runtime\postgresql`.
2. Adjust addresses and ports in `common.ps1` as needed (`HTTP_BIND_ADDRESS` and `MQTT_BIND_ADDRESS` must be that computer's IP or `0.0.0.0`).
3. Run `initialize-database.ps1` (creates a separate database with a random password, stored encrypted in `private`), then `install-schema.ps1` (creates the tables, including the official demo data).
4. Run `start.cmd`.

This instance runs Windows Java and PostgreSQL directly, without Docker, WSL or a virtual machine. It runs as the current Windows user; no Windows service or startup task is installed.

### Access

- Web UI: <http://127.0.0.1:8086>
- MQTT: `172.21.81.134:1886` (reachable by boards on the company network)
- Database: `127.0.0.1:5433`, database name `thingsboard`

The web UI only listens on the local machine. To open it to other computers, change `HTTP_BIND_ADDRESS` in `common.ps1`, restart, and allow port 8086 in the firewall.

### Accounts

Initialization loads the official demo data. Demo devices in the device list are not real machines.

Initialization uses the official demo accounts (`tenant@thingsboard.org`, `sysadmin@thingsboard.org`), whose default passwords are public. Change them before opening the instance to the network, and give each person their own account.

### Start, stop and backup

- `start.cmd`: starts the database and ThingsBoard. The first start can take a while; run the status script before opening the page.
- `stop.cmd`: stops this instance and keeps all data and configuration. Do not stop it during a device update or an important configuration change.
- `status.cmd`: shows processes, database and ports.
- `backup.ps1`: writes a PostgreSQL custom-format dump into `backups`.
- After a reboot or signing out of Windows, run `start.cmd` again. Nothing starts automatically.

The Java heap is limited to 1 GB, and some thread and connection pools are reduced, as a setup for exploring and a small pilot. Total memory use also includes Java non-heap memory, the database and the operating system cache; this is not a production capacity guarantee.

Only HTTP and MQTT are enabled; CoAP, LwM2M, SNMP and Edge are off. The message queue runs in single-node in-memory mode. The existing Carbon and factory server configuration was not changed.

### Files

- `application\thingsboard`: official ThingsBoard Windows package.
- `runtime\java`: separate Java 17 JRE; the system `JAVA_HOME` is not changed.
- `runtime\postgresql`: separate PostgreSQL binaries.
- `data\postgresql`: this instance's database; do not delete it by hand.
- `private`: random database credentials, encrypted with Windows DPAPI for the current user; only the current user and SYSTEM can access the folder. After changing user or computer, the database credentials must be set up again; copying these files is not enough.
- `logs`: application, database and initialization logs.
- `downloads-manifest.json`: official download sources and checksums.

ThingsBoard is pinned to version 4.3.1.8. The download was checked against the SHA-256 of the official GitHub release asset; Java against the SHA-256 in Adoptium's official metadata. PostgreSQL comes from EDB's official Windows binaries; its local SHA-256 is recorded because the official page did not publish one for that package at the time.

`common.ps1` holds the ports and runtime settings. The scripts that start the database and the application load the encrypted local credentials, so the database password never appears on a command line.

### Troubleshooting

Check `logs\thingsboard.out.log`, `logs\thingsboard.err.log` and `logs\postgresql.log` first. ThingsBoard may also write rolling logs under `application\thingsboard\logs`.

If a port is already in use by another process, the start script reports an error and does not stop the other program. Plan database restores and version upgrades separately; do not run the schema script again or overwrite the data folder.
