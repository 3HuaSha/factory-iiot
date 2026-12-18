# carbon-mes

My changes to [Carbon](https://github.com/crbnos/carbon), the open-source ERP/MES the plant runs on. This is not a full checkout.

- `src/` holds files I added, at the same paths as in Carbon. The Telegram code lived under Carbon's `packages/ee`; it's here under `packages/telegram` because I wrote it and it shouldn't carry the enterprise license of that folder.
- `patches/upstream-changes.patch` is every change to Carbon's own files, against upstream commit `9375d45`. Apply it to a checkout of that commit with `git apply`.

What's in it:

| Area | Files |
|---|---|
| Machine counts to work orders, every 5 min | `packages/jobs/.../scheduled/production-sync.ts` |
| Shift closing numbers (报数) from Cloudflare D1, daily | `.../scheduled/baoshu-sync.ts` |
| Restart boards that lost MQTT, over WebSerial | `.../scheduled/board-watchdog.ts` |
| Morning production report on Telegram | `.../scheduled/production-report.ts` |
| Shop-floor PWA: machine grid, detail, alerts, crews, push | `apps/mes/app/modules/shop/`, `apps/mes/app/routes/shop+/` |
| Repair and mold dispatch through Telegram groups | `packages/telegram/` |
| Bulk-activate employees, sign-in rate limit, session fixes | `patches/upstream-changes.patch` |

Licensed AGPLv3, same as Carbon.
