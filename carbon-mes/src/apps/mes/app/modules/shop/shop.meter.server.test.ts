import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@carbon/auth", () => ({
  MACHINE_METER_API_BASE_URL: "http://meter.test",
  MACHINE_METER_API_TIMEOUT_MS: "1000"
}));

vi.mock("@carbon/logger", () => ({
  getLogger: () => ({ warn: vi.fn() })
}));

import {
  fetchMeterShopSnapshot,
  resetMeterSnapshotCache
} from "./shop.meter.server";

const POSTGRES_BOARD = "/api/postgres/machine/getPostgresCurrentBoardStatus";
const POSTGRES_REMAINING = "/api/postgres/machine/getPostgresRemaining";
const STATUS_LOG = "/api/postgres/machine/getMachineStatusLog";

type Routes = {
  board?: unknown;
  remaining?: unknown;
  statusLog?: Record<string, unknown>;
};

function stubMeter(routes: Routes) {
  const fetchMock = vi.fn(async (url: string) => {
    const parsed = new URL(url);
    let body: unknown;
    if (parsed.pathname === POSTGRES_BOARD) body = routes.board;
    else if (parsed.pathname === POSTGRES_REMAINING) body = routes.remaining;
    else if (parsed.pathname === STATUS_LOG)
      body = routes.statusLog?.[parsed.searchParams.get("machine") ?? ""];
    if (body === undefined) return new Response("not found", { status: 404 });
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function statusLogCalls(fetchMock: ReturnType<typeof stubMeter>) {
  return fetchMock.mock.calls
    .map(([url]) => new URL(url))
    .filter((u) => u.pathname === STATUS_LOG)
    .map((u) => u.searchParams.get("machine"));
}

describe("fetchMeterShopSnapshot", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-23T18:00:00.000Z"));
    resetMeterSnapshotCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads each machine's newest status-log row when the board lacks status", async () => {
    const fetchMock = stubMeter({
      board: [
        { machine: "t1", datetime_: "2026-10-23T17:59:00.000Z" },
        { machine: "C12", datetime_: "2026-09-23T14:34:02.000Z" },
        { machine: "C99", datetime_: "2026-09-23T14:34:02.000Z" }
      ],
      remaining: [{ index_: "WO-1", machines: "T1" }],
      statusLog: {
        T1: [
          { machine: "T1", machine_status: "1" },
          { machine: "T1", machine_status: "0" }
        ],
        C12: [{ machine: "C12", machine_status: "4" }]
      }
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(statusLogCalls(fetchMock).sort()).toEqual(["C12", "T1"]);
    expect(snapshot.available).toBe(true);
    expect(snapshot.byMachineId.get("T1")).toEqual({
      machineId: "T1",
      physicalStatus: "running",
      workOrder: "WO-1",
      qrMissing: false,
      notRunningSince: null,
      lastSeen: "2026-10-23T17:59:00.000Z",
      lastData: null,
      machineSilent: false
    });
    expect(snapshot.byMachineId.get("C12")?.physicalStatus).toBe("offline");
    expect(snapshot.byMachineId.has("C99")).toBe(false);
  });

  it("tells a silent machine (停机) from a silent board (失联) by heartbeat", async () => {
    stubMeter({
      board: [
        {
          machine: "T3",
          datetime_: "2026-10-23T17:25:00.000Z",
          last_heartbeat: "2026-10-23T17:59:30.000Z"
        },
        {
          machine: "T14",
          datetime_: "2026-10-23T17:25:00.000Z",
          last_heartbeat: "2026-10-23T17:25:00.000Z"
        },
        {
          machine: "T22",
          datetime_: "2026-10-23T17:59:00.000Z",
          last_heartbeat: "2026-10-23T17:59:30.000Z"
        }
      ],
      remaining: [],
      statusLog: {
        T3: [{ machine_status: "0" }],
        T14: [{ machine_status: "1" }],
        T22: [{ machine_status: "1" }]
      }
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(snapshot.byMachineId.get("T3")).toMatchObject({
      physicalStatus: "stopped",
      machineSilent: true,
      notRunningSince: "2026-10-23T17:25:00.000Z"
    });
    expect(snapshot.byMachineId.get("T14")).toMatchObject({
      physicalStatus: "offline",
      machineSilent: false
    });
    expect(snapshot.byMachineId.get("T22")).toMatchObject({
      physicalStatus: "running",
      machineSilent: false
    });
  });

  it("treats a heartbeating board that never sent machine data as 停机", async () => {
    stubMeter({
      board: [
        {
          machine: "T16",
          datetime_: null,
          last_heartbeat: "2026-10-23T17:59:40.000Z"
        },
        { machine: "CM5", datetime_: null, last_heartbeat: "2026-10-23T12:00:00.000Z" }
      ],
      remaining: [],
      statusLog: { T16: [], CM5: [] }
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(snapshot.byMachineId.get("T16")).toMatchObject({
      physicalStatus: "stopped",
      machineSilent: true,
      notRunningSince: null,
      lastData: null
    });
    expect(snapshot.byMachineId.get("CM5")).toMatchObject({
      physicalStatus: "offline",
      machineSilent: false
    });
  });

  it("drops the stale 单号 when the newest data says the QR was not scanned", async () => {
    stubMeter({
      board: [
        { machine: "T5", MachineStatus: "0", qr_missing: true },
        { machine: "C1", MachineStatus: "1", qr_missing: false },
        { machine: "CM1", MachineStatus: "1" }
      ],
      remaining: [
        { index_: "40164#T", machines: "T5" },
        { index_: "40588#C", machines: "C1" },
        { index_: "38819#CM", machines: "CM1" }
      ]
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(snapshot.byMachineId.get("T5")).toMatchObject({
      qrMissing: true,
      workOrder: null
    });
    expect(snapshot.byMachineId.get("C1")).toMatchObject({
      qrMissing: false,
      workOrder: "40588#C"
    });
    expect(snapshot.byMachineId.get("CM1")).toMatchObject({
      qrMissing: false,
      workOrder: "38819#CM"
    });
  });

  it("skips the status log when the board already carries status", async () => {
    const fetchMock = stubMeter({
      board: [{ Machine: "T1", MachineStatus: "1" }],
      remaining: []
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(statusLogCalls(fetchMock)).toEqual([]);
    expect(snapshot.byMachineId.get("T1")?.physicalStatus).toBe("running");
  });

  it("leaves a machine unknown when its status log fails or is empty", async () => {
    stubMeter({
      board: [{ machine: "T1" }, { machine: "T2" }, { machine: "T3" }],
      remaining: [],
      statusLog: {
        T1: new Error("connect ECONNREFUSED"),
        T2: [],
        T3: [{ machine_status: "2" }]
      }
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(snapshot.available).toBe(true);
    expect(snapshot.byMachineId.get("T1")?.physicalStatus).toBe("unknown");
    expect(snapshot.byMachineId.get("T2")?.physicalStatus).toBe("unknown");
    expect(snapshot.byMachineId.get("T3")?.physicalStatus).toBe("stopped");
  });

  it("reports unavailable when every endpoint fails", async () => {
    stubMeter({
      board: new Error("timeout"),
      remaining: new Error("timeout")
    });

    const snapshot = await fetchMeterShopSnapshot();

    expect(snapshot.available).toBe(false);
    expect(snapshot.byMachineId.size).toBe(0);
  });

  it("shares one snapshot across calls within the cache window", async () => {
    const fetchMock = stubMeter({
      board: [{ Machine: "T1", MachineStatus: "1" }],
      remaining: []
    });

    await fetchMeterShopSnapshot();
    await fetchMeterShopSnapshot();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
