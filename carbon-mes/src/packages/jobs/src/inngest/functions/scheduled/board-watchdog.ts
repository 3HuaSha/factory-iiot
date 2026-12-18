/**
 * MachineMeter board watchdog, every 5 minutes.
 *
 * A board sometimes loses MQTT for good while its WiFi and WebSerial still
 * work (out of sockets / memory); sending `restart` over WebSerial brings it
 * back. This does that for the boards whose heartbeat has stopped:
 *
 *  - lost = last heartbeat 10 min – 3 h ago (longer means the machine is
 *    probably powered off). Tried at 10, 40, 70 … min, not on every run.
 *  - the board's IP is the work center's `板子IP` custom field.
 *  - before restarting, the board must answer `index` with the order the
 *    machine was last running, so a wrong IP never restarts another board.
 *
 * WebSerial v2 frames: [0xAB, 0xCD, type, …]; type 2 = text to the board
 * (`len` lo/hi incl. a trailing 0), type 1 = a line from it (text at +14).
 */
import { inngest } from "../../client";
import { carbonQueries, first, meterGet } from "./production-sync";

const LOST_AFTER_MIN = 10;
const GIVE_UP_AFTER_MIN = 180;
const RETRY_EVERY_MIN = 30;
const RUN_EVERY_MIN = 5;
const SOCKET_TIMEOUT_MS = 6000;
const FRAME = [0xab, 0xcd];

type BoardRow = { machine: string | null; last_heartbeat: string | null };
type MeterRow = { machine: string | null; index_: string | null; datetime_: string | null };

/** Sends `command`, collects the board's lines for `listenMs`, then closes. */
function webSerial(ip: string, command: string, listenMs: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    let opened = false;
    let settled = false;
    const ws = new WebSocket(`ws://${ip}:443/wserial`);
    ws.binaryType = "arraybuffer";
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {}
      resolve(opened ? lines : null);
    };
    setTimeout(finish, SOCKET_TIMEOUT_MS);
    ws.onopen = () => {
      opened = true;
      const text = new TextEncoder().encode(command);
      const len = text.length + 1;
      setTimeout(() => ws.send(new Uint8Array([...FRAME, 2, len & 255, len >> 8, ...text, 0])), 200);
      setTimeout(finish, 200 + listenMs);
    };
    ws.onmessage = (message) => {
      const bytes = new Uint8Array(message.data as ArrayBuffer);
      for (let i = 0; i + 14 <= bytes.length; i++) {
        if (bytes[i] !== FRAME[0] || bytes[i + 1] !== FRAME[1] || bytes[i + 2] !== 1) continue;
        const len = bytes[i + 12]! | (bytes[i + 13]! << 8);
        lines.push(new TextDecoder().decode(bytes.slice(i + 14, i + 14 + len)).trim());
      }
    };
    ws.onerror = finish;
  });
}

async function watchBoards(logger: { info: (...args: unknown[]) => void }) {
  const { table, must } = carbonQueries();
  const now = Date.now();

  const lost = new Map<string, number>(); // machine → minutes since heartbeat
  for (const board of await meterGet<BoardRow[]>("/postgres/machine/getPostgresCurrentBoardStatus")) {
    const machine = board.machine?.trim().toUpperCase();
    const at = Date.parse(board.last_heartbeat ?? "");
    if (!machine || Number.isNaN(at)) continue;
    const minutes = (now - at) / 60_000;
    const due = (minutes - LOST_AFTER_MIN) % RETRY_EVERY_MIN < RUN_EVERY_MIN;
    if (minutes >= LOST_AFTER_MIN && minutes < GIVE_UP_AFTER_MIN && due) lost.set(machine, Math.round(minutes));
  }
  if (!lost.size) return { lost: 0 };

  const companyId = first(await must<{ id: string }[]>("company", table("company").select("id")), "company").id;
  const ipField = (
    await must<{ id: string }[]>(
      "board ip field",
      table("customField").select("id").eq("companyId", companyId).eq("table", "workCenter").eq("name", "板子IP")
    )
  )[0]?.id;
  const ipByMachine = new Map<string, string>();
  for (const wc of await must<{ name: string; customFields: Record<string, unknown> | null }[]>(
    "workCenter",
    table("workCenter").select("name, customFields").eq("companyId", companyId).eq("active", true)
  )) {
    const ip = ipField ? String(wc.customFields?.[ipField] ?? "").trim() : "";
    if (ip) ipByMachine.set(wc.name.toUpperCase(), ip);
  }

  // The order each machine last ran, from today's and yesterday's meter rows.
  const lastIndex = new Map<string, { at: string; order: string }>();
  for (const offset of [1, 0]) {
    const date = new Date(now - offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    for (const row of await meterGet<MeterRow[]>("/postgres/machine/getMeterByDate", { date })) {
      const machine = row.machine?.trim().toUpperCase();
      const order = row.index_?.split("#")[0]?.trim();
      if (!machine || !order || !row.datetime_ || !lost.has(machine)) continue;
      if (row.datetime_ >= (lastIndex.get(machine)?.at ?? "")) lastIndex.set(machine, { at: row.datetime_, order });
    }
  }

  const results: Record<string, string> = {};
  for (const [machine, minutes] of lost) {
    const ip = ipByMachine.get(machine);
    if (!ip) {
      results[machine] = `${minutes}分钟无心跳，没有板子IP`;
      continue;
    }
    const lines = await webSerial(ip, "index", 2500);
    if (!lines) {
      results[machine] = `${minutes}分钟无心跳，${ip} 连不上`;
      continue;
    }
    const answered = lines[lines.indexOf("Current Index:") + 1];
    const expected = lastIndex.get(machine)?.order;
    if (lines.indexOf("Current Index:") < 0 || !expected || answered !== expected) {
      results[machine] = `${minutes}分钟无心跳，${ip} 回答 ${answered ?? "无"}，应为 ${expected ?? "未知"}，未重启`;
      continue;
    }
    await webSerial(ip, "restart", 500);
    results[machine] = `${minutes}分钟无心跳，已重启 ${ip}`;
  }
  logger.info("board watchdog", results);
  return { lost: lost.size, results };
}

export const boardWatchdogFunction = inngest.createFunction(
  { id: "board-watchdog", retries: 0, concurrency: { limit: 1 } },
  [{ cron: `*/${RUN_EVERY_MIN} * * * *` }, { event: "carbon/board-watchdog.run" }],
  async ({ step, logger }) => step.run("restart-lost-boards", () => watchBoards(logger))
);
