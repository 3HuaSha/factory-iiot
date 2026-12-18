# factory-iiot

Machine data for a plastics packaging plant: about 100 injection and tube machines, each with an ESP32 board counting cycles, and the software that turns those counts into work-order progress, shift output and a morning report.

Two systems run on one Windows server. ThingsBoard handles what the boards say. Carbon (an open-source ERP/MES, heavily customized here) handles what that means for production. They keep separate databases and talk through a read-only pull every couple of minutes.

![ThingsBoard floor map](docs/floor-map.png)

## How it fits together

```mermaid
flowchart LR
  subgraph floor[Shop floor]
    B[ESP32 boards x101<br/>RS485 machine counters]
  end

  subgraph tb[ThingsBoard]
    TBN[tb-node<br/>devices, alarms, OTA]
    PG17[(postgres 17<br/>raw telemetry 7 days)]
    SUM[summary<br/>rolls counts into the viva schema]
  end

  subgraph carbon[Carbon ERP / MES]
    SYNC[production-sync<br/>counts to work orders]
    MES[MES shop pages<br/>machine status, repairs]
    DB[(supabase postgres)]
    REP[production-report<br/>daily Telegram report]
  end

  B -- MQTT 1886 --> TBN
  TBN --> PG17
  SUM --> PG17
  PG17 -- read-only, every 2 min --> SYNC
  SYNC --> DB
  DB --> MES
  DB --> REP
  MES -- restart / commands via API --> TBN
  CADDY[Caddy 443<br/>single entry point] --> TBN
  CADDY --> MES
  DB -. next .-> MB[Metabase + AI analysis]
```

| Layer | Folder | What's in it |
|---|---|---|
| Boards | [`firmware/`](firmware) | ESP32-C3/S3 sketch: reads the machine counter over RS485, provisions itself in ThingsBoard, sends telemetry over MQTT, OTA updates, WebSerial diagnostics |
| Device backend | [`thingsboard/`](thingsboard) | Docker deployment of ThingsBoard CE, the floor map and board dashboards, alarm rules, the `summary` roll-up, `viva-api`, backup/restore and GitLab CI |
| Production system | [`carbon-mes/`](carbon-mes) | Only my changes to [Carbon](https://github.com/crbnos/carbon): production sync, board watchdog, daily report, shop-floor PWA, Telegram repair/mold dispatch |
| Server | [`deploy/`](deploy) | Carbon's compose files, Caddy, deploy scripts, the Telegram relay |

## The parts I spent the most time on

**Boards that register themselves.** A new board computes its own access token from its MAC address and provisions itself on first connect, so flashing 100 boards doesn't mean typing 100 tokens. Which machine a board sits on, its cavity count and the alarm threshold are pushed down as shared attributes. Firmware updates go out through ThingsBoard OTA, and a board that rejects a package remembers it instead of retrying forever.

**Counts become work-order progress.** `production-sync` turns machine counts into Carbon production rows: one row per machine, date, shift and order, keyed so a re-run never double counts and the current shift updates in place. When the line leader files the shift's closing numbers (报数), those win over the raw counter, and the counter is multiplied by the cavity count from 报数 instead of the board's own (which was wrong on the cap machines). Order numbers the boards scan are checked against the ERP first, so a misread QR code like `4p900` gets reported instead of creating a junk job.

**A board that drops off gets restarted.** Boards sometimes lose MQTT while WiFi still works. `board-watchdog` finds boards whose heartbeat stopped 10 minutes to 3 hours ago, checks over WebSerial that the board at that IP is running the order it should be, and only then sends `restart`. It backs off to every 30 minutes so it doesn't hammer a board that's actually powered off.

**Shop-floor phone app.** The MES got a PWA for the floor: a machine grid colored by status (running, idle with an order, stopped, lost contact), machine detail with "report a problem", and repair/mold crew boards. Problems go to Telegram groups, the crew marks them done there, and the machine page follows. Lock-screen web push for alerts.

**Morning report.** At 08:45 the plant manager gets yesterday's output per machine and order, orders completed, breakdowns and QC issues on Telegram. The numbers are computed in SQL; an LLM only writes the short analysis around them, and a plain summary goes out if it doesn't answer.

## Status

This is a live system, mid-migration. Right now:

- Boards, ThingsBoard, alarms, OTA and the floor map are in production.
- `production-sync` still reads the older MachineMeter source every 5 minutes. Switching it to read ThingsBoard's `viva` tables every 2 minutes is the current step; both run side by side for a week before the old pipeline is turned off.
- Next: Metabase and AI analysis reading straight from Carbon's database, replacing the spreadsheet-based reports.

## Notes

- `carbon-mes/` is not a full Carbon checkout. New files are under `carbon-mes/src/` at the same paths as in Carbon; changes to Carbon's own files are in `carbon-mes/patches/upstream-changes.patch`, against upstream commit `9375d45`. Carbon is AGPLv3, and so are these changes.
- No secrets in this repo. Deploy settings come from `.env` files, see the `.env.example` next to each compose file.
- Board IPs in the floor map widget and the server IP are private LAN addresses.
