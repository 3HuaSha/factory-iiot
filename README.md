# factory-iiot

Machine data for a plastics packaging plant: about 100 injection and tube machines, each with an ESP32 board counting cycles, the software that turns those counts into work-order progress, shift output and a morning report, and Metabase for analysis on top of the production data.

![ESP32](https://img.shields.io/badge/ESP32--C3%20%2F%20S3-Arduino-E7352C?logo=espressif&logoColor=white)
![ThingsBoard](https://img.shields.io/badge/ThingsBoard%20CE-4.3-305680)
![MQTT](https://img.shields.io/badge/MQTT-660066?logo=mqtt&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Inngest](https://img.shields.io/badge/Inngest-jobs-111111)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue)

![ThingsBoard floor map: every machine on the floor, colored by status](docs/floor-map.png)

Two systems run on one Windows server. **ThingsBoard** handles what the boards say. **Carbon** (an open-source ERP/MES, heavily customized here) handles what that means for production. They keep separate databases and talk through a read-only pull every couple of minutes. **Metabase** runs the management dashboards: tube and cap matching, quality, inventory aging and pallet tracing.

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [How a count becomes production](#how-a-count-becomes-production)
- [Tech stack](#tech-stack)
- [Getting started](#getting-started)
- [Repository layout](#repository-layout)
- [Status and roadmap](#status-and-roadmap)
- [Notes](#notes)

## What it does

### Boards that set themselves up

Each machine has an ESP32-C3 or S3 reading its counter over RS485. On first connect a board derives its access token from its MAC address (HMAC-SHA256 with the device profile's provision secret) and registers itself in ThingsBoard, so flashing 100 boards doesn't mean typing 100 tokens. Which machine a board sits on, its cavity count and the alarm threshold are pushed down as shared attributes from a binding panel on the board's page.

Firmware updates go out through ThingsBoard OTA. A board that fails to verify a package remembers it and doesn't retry it forever. Every board also serves a WebSerial console for `diag` and `restart`.

### A floor map and alarms people actually look at

The floor map shows every machine in its real position, colored by state: running, stopped, idle, no data from the machine, board offline. Clicking a machine opens the board page with its telemetry, binding and a maintenance log that's kept permanently (as an attribute, since raw telemetry is only kept 7 days).

<img src="docs/alarms.png" alt="ThingsBoard alarm list" width="720">

Alarm rules raise *machine stopped*, *can't read the machine*, *weak WiFi signal* and *board offline*. Offline waits 15 minutes before firing, because boards reboot and machines get power-cycled; the notification goes out as soon as it fires.

### Counts become work-order progress

`production-sync` in Carbon turns machine counts into production rows: one per machine, date, shift and order, keyed so a re-run never double counts and the current shift updates in place. Order numbers the boards scan from the job QR code are checked against the ERP first, so a misread like `4p900` gets reported instead of creating a junk job. Each tube or cap operation also gets its mold attached, and the operation name shows the mold and cavity count.

When the line leader files the shift's closing numbers (报数), those win over the raw counter for that shift. For shifts without them, the counter is multiplied by the cavity count from 报数, because the board's own value was wrong on the cap machines.

### Boards that drop off get restarted

Boards sometimes lose MQTT while WiFi still works. `board-watchdog` finds boards whose heartbeat stopped 10 minutes to 3 hours ago and, before doing anything, asks the board at that IP over WebSerial which order it's running. Only if that matches the machine's last order does it send `restart`, so a stale IP never reboots the wrong board. It retries at 10, 40, 70 minutes rather than every run.

### A phone app for the shop floor

Carbon's MES got a PWA for supervisors and repair crews: a machine grid by status (running, idle with an order, stopped, lost contact, QR not scanned), a machine page with *report a problem*, and boards for the repair and mold crews. Problems go to Telegram groups, the crew marks them done there, and the machine page follows. Alerts reach the lock screen through web push.

### A morning report

At 08:45 the plant manager gets yesterday's output per machine and order, orders completed and created, breakdowns and QC issues on Telegram. The numbers are computed in SQL from Carbon's tables; an LLM only writes a short analysis around them, and a plain summary goes out if it doesn't answer in time.

### Management dashboards in Metabase

<img src="docs/metabase.png" alt="Metabase management overview" width="720">

Every morning a script signs in to the ERP, downloads yesterday's 14 reports and imports them into a local Postgres, keeping the source file and row for every number. SQL views turn that into what supervisors ask about: which work orders are short on caps, where rejects cluster by product and machine, how old the finished goods are, and where a given pallet is now. Type a work order or pallet barcode and one page shows its whole history. Details in [metabase/README.md](metabase/README.md).

## Architecture

```mermaid
flowchart LR
  subgraph floor[Shop floor]
    B[ESP32 boards x101<br/>RS485 machine counters]
  end

  subgraph tb[ThingsBoard]
    TBN[tb-node<br/>devices, alarms, OTA]
    PG17[(postgres 17<br/>raw telemetry 7 days)]
    SUM[summary<br/>shift and hourly roll-ups]
  end

  subgraph carbon[Carbon ERP / MES]
    SYNC[production-sync]
    WD[board-watchdog]
    MES[MES shop PWA]
    DB[(supabase postgres)]
    REP[production-report]
  end

  B -- MQTT 1886 --> TBN
  TBN --> PG17
  SUM --> PG17
  PG17 -- read-only, every 2 min --> SYNC
  SYNC --> DB
  DB --> MES
  DB --> REP
  REP -- Telegram --> TG[Plant manager]
  MES -- Telegram --> CREW[Repair / mold crews]
  WD -- WebSerial restart --> B
  CADDY[Caddy 443] --> TBN
  CADDY --> MES
  MIS[ERP daily reports] --> MB[Metabase<br/>management dashboards]
  DB -. next .-> MB
```

ThingsBoard only knows boards. Carbon only knows machines, orders and people. Each has its own Postgres, and the only link is a read-only account Carbon uses to read ThingsBoard's `viva` schema. Both compose projects share one Docker network, database ports aren't exposed, and Caddy is the single way in from the browser.

| | ThingsBoard | Carbon |
|---|---|---|
| Used by | Equipment staff, engineers | Floor, production, QC, management |
| Owns | Board onboarding, credentials, OTA, raw telemetry, alarms, online status | Work orders, scheduling, shift output, scrap, downtime reasons, reports |
| Database | Postgres 17 (`thingsboard` + `viva` summary schema) | Supabase Postgres 15 |
| Keeps | Raw telemetry 7 days, summaries for good | Everything |

## How a count becomes production

1. The board reads the counter every cycle and publishes the count (`qty`), the scanned order (`index`), `status`, `machine` and `rssi` to ThingsBoard over MQTT. Readings are queued on the board, so a short network drop loses nothing.
2. Rule chains and calculated fields set the machine state and raise alarms.
3. The `summary` container rolls telemetry into `viva.shift_production`, `viva.hourly_production`, `viva.status_change` and `viva.order_change`, with a checkpoint so it picks up where it left off.
4. Carbon's `production-sync` reads those tables, works out each machine's count since the last run and books it on the work order bound to that machine.
5. 报数 (the shift closing entry) arrives once a day at 08:30 through `baoshu-sync` and replaces the counter figure for the shifts it covers.
6. At 08:45 `production-report` sends the day's summary.

## Tech stack

| Area | What |
|---|---|
| Firmware | Arduino on ESP32-C3/S3, PubSubClient, ArduinoJson, ESPAsyncWebServer + WebSerial, mbedTLS, esp_ota |
| Device platform | ThingsBoard CE 4.3 (official image), rule chains, calculated fields, custom widgets |
| Storage | PostgreSQL 17 (ThingsBoard), Supabase Postgres 15 (Carbon), Cloudflare D1 (报数) |
| Production system | Carbon ERP/MES: React Router, TypeScript, Supabase, Inngest scheduled jobs |
| Messaging | MQTT, Telegram Bot API, Web Push (VAPID) |
| Report | Qwen through DashScope (OpenAI-compatible), with a no-LLM fallback |
| Analytics | Metabase (open-source JAR, own Java runtime), PostgreSQL 17, Python + openpyxl import, Playwright report download |
| Ops | Docker Compose on Windows (WSL2), Caddy, GitLab CI with a runner on the server, pg_dump backups |

## Getting started

You need Docker with Compose, a machine with a fixed LAN IP, and an ESP32-C3 or S3 board with an RS485 transceiver.

**1. ThingsBoard**

```bash
cd thingsboard
cp .env.example .env              # set POSTGRES_PASSWORD
docker compose up -d postgres
docker compose run --rm -e INSTALL_TB=true -e LOAD_DEMO=false thingsboard
docker compose up -d
```

Open `http://<server IP>:8086`, then import the device profile, rule chains, widgets and dashboards from `thingsboard/config/`. Set your own `provisionDeviceSecret` in the device profile. [thingsboard/README.md](thingsboard/README.md) covers restoring from a dump, backups and CI.

**2. A board**

Set `thingsBoardHost`, WiFi and the provision key/secret in `firmware/viva_board_v21_3_tb1.ino` to match your setup, then flash over USB:

```powershell
cd firmware
.\flash_usb.ps1
```

The board shows up in ThingsBoard on its own. Bind it to a machine from the board page.

**3. Carbon**

```bash
git clone https://github.com/crbnos/carbon && cd carbon
git checkout 9375d45
git apply ../factory-iiot/carbon-mes/patches/upstream-changes.patch
cp -r ../factory-iiot/carbon-mes/src/. .
```

Then deploy with the compose files in [`deploy/`](deploy) (copy `.env.example` to `.env` first). See [deploy/README.md](deploy/README.md).

## Repository layout

```
factory-iiot/
├─ firmware/       ESP32 sketch and USB flashing script
├─ thingsboard/
│  ├─ config/      device profile, rule chains, calculated fields, dashboards, widgets
│  ├─ summary/     roll-up of telemetry into the viva schema
│  ├─ viva-api/    the old meter API's machine endpoints, served from ThingsBoard data
│  ├─ ci/          GitLab CI deploy script
│  └─ docker-compose.yml, backup and restore scripts
├─ carbon-mes/
│  ├─ src/         files added to Carbon, same paths as upstream
│  └─ patches/     changes to Carbon's own files, against 9375d45
├─ metabase/       ERP report import, analytics SQL views, dashboard definitions
├─ deploy/         Carbon compose files, Caddy, deploy scripts, Telegram relay
└─ docs/           screenshots
```

## Status and roadmap

This is a live system, mid-migration.

- [x] Boards on ThingsBoard with self-provisioning and OTA
- [x] Floor map, board pages, alarms, maintenance log
- [x] Shop-floor PWA, Telegram repair and mold dispatch, morning report
- [x] `viva-api` serving the old meter endpoints from ThingsBoard data
- [x] GitLab CI: check on merge requests and main, one-click manual deploy to production
- [ ] `production-sync` reading ThingsBoard every 2 minutes. Today it still reads the older MachineMeter source every 5 minutes; both will run side by side for a week before the switch.
- [ ] `board-watchdog` restarting boards through the ThingsBoard API instead of WebSerial
- [ ] Turn off the old MQTT broker and meter pipeline
- [x] Metabase dashboards on the ERP's daily reports
- [ ] Metabase and AI analysis reading straight from Carbon's database instead of the reports

## Notes

- `carbon-mes/` is not a full Carbon checkout, only my changes. Carbon is AGPLv3 and so are these changes. The Telegram code sat under Carbon's `packages/ee` (commercial license) in our tree; I wrote it, so it's here under `packages/telegram`.
- No secrets are kept in this repo apart from the firmware's LAN-only WiFi and provisioning values. Deploy settings come from `.env` files; see the `.env.example` next to each compose file.
- Board IPs in the floor map widget and the server IP are private LAN addresses.
