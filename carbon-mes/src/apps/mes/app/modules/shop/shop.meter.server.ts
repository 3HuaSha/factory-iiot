/**
 * MachineMeter HTTP client for MES `/shop`.
 *
 * Same API tree kanban-dashboard uses (postgres paths by default). Base URL
 * comes from `MACHINE_METER_API_BASE_URL` — never hardcode factory LAN.
 *
 * MachineMeter lives on the factory internal network. Railway (and most cloud
 * hosts) cannot reach `172.21.*` directly — production needs an HTTPS tunnel
 * or reverse-proxy that exposes the same `/api/postgres/machine/…` paths, or
 * an on-prem sync that pushes status/WO into Carbon. Unset / unreachable →
 * fail open to Carbon-only shop status (报问题 / 待开机 still work).
 */

import {
  MACHINE_METER_API_BASE_URL,
  MACHINE_METER_API_TIMEOUT_MS
} from "@carbon/auth";
import { getLogger } from "@carbon/logger";
import type { ShopOrderInfo } from "./shop.types";
import {
  isMeterMachineSilent,
  isMeterSignalLost,
  type MeterPhysicalStatus,
  mapMeterStatusCode,
  meterNotRunningSince,
  minutesSince,
  normalizeMeterMachineId,
  normalizeMeterWorkOrder
} from "./shop.utils";

const logger = getLogger("mes", "shop-meter");

const DEFAULT_TIMEOUT_MS = 8_000;
const STATUS_LOG_CONCURRENCY = 16;
// Status needs one request per machine, so concurrent /shop loads share a
// snapshot instead of each fanning out ~100 requests.
const SNAPSHOT_TTL_MS = 10_000;

let cachedSnapshot: { at: number; promise: Promise<MeterShopSnapshot> } | null =
  null;

export function resetMeterSnapshotCache() {
  cachedSnapshot = null;
}

// MIS order facts change rarely (warehouse qty a few times a shift).
const ORDER_INFO_TTL_MS = 60_000;
const orderInfoCache = new Map<
  string,
  { at: number; promise: Promise<ShopOrderInfo | null> }
>();

function misText(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  const text = String(value).trim();
  return text && text.toUpperCase() !== "NULL" ? text : null;
}

function misNumber(row: Record<string, unknown>, key: string): number | null {
  const text = misText(row, key)?.replace(/,/g, "");
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * MIS facts for a MachineMeter index (`40020-1#T` → order `40020-1`) via the
 * MachineMeter API's `/api/details/getMIS`. Null when unset, unknown or down —
 * the machine page simply hides the section.
 */
export function fetchMisOrderInfo(
  index: string | null | undefined
): Promise<ShopOrderInfo | null> {
  const [orderPart, segmentPart] = String(index ?? "").split("#");
  const order = orderPart?.trim();
  const base = baseUrl();
  if (!order || !base) return Promise.resolve(null);

  const now = performance.now();
  const cached = orderInfoCache.get(order);
  if (cached && now - cached.at < ORDER_INFO_TTL_MS) {
    return cached.promise.then((info) =>
      info ? { ...info, segment: segmentPart?.trim() || null } : null
    );
  }

  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    try {
      const rows = normalizeArray(
        await fetchJson(
          `${base}/api/details/getMIS?index=${encodeURIComponent(order)}`,
          controller.signal
        )
      );
      if (rows.length === 0) return null;
      const row = asRecord(rows[0]);
      const size = [misText(row, "TubeDiameter"), misText(row, "Status_TubeLength")]
        .filter(Boolean)
        .join("×");
      const product =
        [size, misText(row, "Status_Color_R")].filter(Boolean).join(" ") || null;
      return {
        order,
        segment: segmentPart?.trim() || null,
        product,
        label: misText(row, "Status_Label_R"),
        tubeMaterial: misText(row, "Status_Material_R"),
        tubeColor: misText(row, "Status_Color_R"),
        tubeMold: misText(row, "TubeMoldNum"),
        capMold: misText(row, "CapMoldNum") ?? misText(row, "Status_CapMold"),
        capMaterial: misText(row, "Cap_Status_Material_R"),
        capColor: misText(row, "Cap_Status_Color_R") ?? misText(row, "Status_OColor"),
        orifice: misText(row, "Status_Orifice_R"),
        orderQuantity: misNumber(row, "Spec_QTY"),
        warehouseQuantity: misNumber(row, "Warehouse_QTY"),
        capReceived: null,
        capOnHand: null
      } satisfies ShopOrderInfo;
    } catch (error) {
      logger.warn("MIS order lookup failed", {
        order,
        error: error instanceof Error ? error.message : String(error)
      });
      orderInfoCache.delete(order);
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();

  orderInfoCache.set(order, { at: now, promise });
  return promise;
}

export type { MeterPhysicalStatus };

export type MeterMachineSnapshot = {
  /** Normalized machine id (uppercase), e.g. T1 / C12. */
  machineId: string;
  physicalStatus: MeterPhysicalStatus;
  /**
   * Current WO / 单号 from Meter `Index_` (Remaining / scanner). Null while
   * `qrMissing`: the board keeps reporting the last scanned 单号.
   */
  workOrder: string | null;
  /** Newest machine data says the job QR was not scanned (`qr_missing`). */
  qrMissing: boolean;
  /** ISO time the machine stopped running (status log), null while running. */
  notRunningSince: string | null;
  /**
   * ISO time of the board's last heartbeat (BoardHeartbeat.last_heartbeat),
   * or of its last machine data when the API sends no heartbeat.
   */
  lastSeen: string | null;
  /**
   * ISO time of the board's last machine data (BoardStatus.datetime_). Null
   * when the API sends no heartbeat: a silent machine then looks like a
   * silent board.
   */
  lastData: string | null;
  /** Board heartbeats but has sent no machine data for NO_MACHINE_DATA_MINUTES. */
  machineSilent: boolean;
};

export type MeterShopSnapshot = {
  byMachineId: Map<string, MeterMachineSnapshot>;
  /** True when base URL is set and at least one fetch succeeded. */
  available: boolean;
};

function timeoutMs(): number {
  const raw = MACHINE_METER_API_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

function baseUrl(): string | null {
  const raw = MACHINE_METER_API_BASE_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function normalizeArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.data)) return record.data;
    if (Array.isArray(record.result)) return record.result;
    if (Array.isArray(record.rows)) return record.rows;
  }
  return [];
}

function pickField(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (row[key] != null && row[key] !== "") return row[key];
  }
  return null;
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal
  });
  if (!response.ok) {
    throw new Error(`MachineMeter HTTP ${response.status}`);
  }
  return response.json();
}

/**
 * Fetch current board status + per-machine status log + Remaining (Index_ 单号).
 * Cached for SNAPSHOT_TTL_MS.
 * Returns empty / available:false when unset or any hard failure.
 */
export function fetchMeterShopSnapshot(): Promise<MeterShopSnapshot> {
  const now = performance.now();
  if (cachedSnapshot && now - cachedSnapshot.at < SNAPSHOT_TTL_MS) {
    return cachedSnapshot.promise;
  }
  const promise = loadMeterShopSnapshot();
  cachedSnapshot = { at: now, promise };
  return promise;
}

async function loadMeterShopSnapshot(): Promise<MeterShopSnapshot> {
  const base = baseUrl();
  if (!base) {
    return { byMachineId: new Map(), available: false };
  }

  const ms = timeoutMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);

  try {
    const boardUrl = `${base}/api/postgres/machine/getPostgresCurrentBoardStatus`;
    const remainingUrl = `${base}/api/postgres/machine/getPostgresRemaining`;

    const [boardResult, remainingResult] = await Promise.allSettled([
      fetchJson(boardUrl, controller.signal),
      fetchJson(remainingUrl, controller.signal)
    ]);

    const byMachineId = new Map<string, MeterMachineSnapshot>();
    // Heartbeating boards that have never sent machine data (no BoardStatus row).
    const neverSentData = new Set<string>();

    if (boardResult.status === "fulfilled") {
      for (const raw of normalizeArray(boardResult.value)) {
        const row = asRecord(raw);
        const machineId = normalizeMeterMachineId(
          pickField(row, "Machine", "machine")
        );
        if (!machineId || machineId.includes("99")) continue;
        const lastData = pickField(row, "datetime_", "DateTime_");
        const lastHeartbeat = pickField(row, "last_heartbeat", "LastHeartbeat");
        const lastSeen = lastHeartbeat ?? lastData;
        if (lastHeartbeat != null && lastData == null) neverSentData.add(machineId);
        const qrMissing = pickField(row, "qr_missing", "QrMissing");
        byMachineId.set(machineId, {
          machineId,
          physicalStatus: mapMeterStatusCode(
            pickField(row, "MachineStatus", "machine_status")
          ),
          workOrder: null,
          qrMissing: qrMissing === true || qrMissing === "true",
          notRunningSince: null,
          lastSeen: lastSeen == null ? null : String(lastSeen),
          lastData:
            lastHeartbeat == null || lastData == null ? null : String(lastData),
          machineSilent: false
        });
      }
    } else {
      logger.warn("MachineMeter board status fetch failed", {
        error:
          boardResult.reason instanceof Error
            ? boardResult.reason.message
            : String(boardResult.reason)
      });
    }

    // The postgres BoardStatus table carries only {machine, datetime_}; the
    // live status is the newest MachineStatusChanges row, served one machine
    // at a time. (The SQL Server `/api/machine/…` tree is no longer fed.)
    const unknownIds = [...byMachineId.values()]
      .filter((m) => m.physicalStatus === "unknown")
      .map((m) => m.machineId);
    let statusLogFulfilled = false;
    let statusLogFailures = 0;
    for (let i = 0; i < unknownIds.length; i += STATUS_LOG_CONCURRENCY) {
      const batch = unknownIds.slice(i, i + STATUS_LOG_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map((machineId) =>
          fetchJson(
            `${base}/api/postgres/machine/getMachineStatusLog?machine=${encodeURIComponent(machineId)}`,
            controller.signal
          )
        )
      );
      results.forEach((result, idx) => {
        if (result.status !== "fulfilled") {
          statusLogFailures++;
          return;
        }
        statusLogFulfilled = true;
        // Newest first; the walk back to the last running row dates the stop.
        const log = normalizeArray(result.value).map((raw) => {
          const row = asRecord(raw);
          const datetime = pickField(row, "datetime_", "DateTime_");
          return {
            datetime: datetime == null ? null : String(datetime),
            status: mapMeterStatusCode(
              pickField(row, "machine_status", "MachineStatus")
            )
          };
        });
        const physicalStatus = log[0]?.status ?? "unknown";
        const existing = byMachineId.get(batch[idx]!);
        if (existing && physicalStatus !== "unknown") {
          byMachineId.set(batch[idx]!, {
            ...existing,
            physicalStatus,
            notRunningSince: meterNotRunningSince(log)
          });
        }
      });
    }
    if (statusLogFailures > 0) {
      logger.warn("MachineMeter status log fetch failed", {
        failed: statusLogFailures,
        total: unknownIds.length
      });
    }

    // A silent board keeps its last status; do not trust it past NO_SIGNAL_MINUTES.
    // A board that still heartbeats without machine data has a silent machine.
    const now = new Date();
    for (const [machineId, snap] of byMachineId) {
      if (isMeterSignalLost(minutesSince(snap.lastSeen, now))) {
        byMachineId.set(machineId, {
          ...snap,
          physicalStatus: "offline",
          notRunningSince: null
        });
      } else if (
        neverSentData.has(machineId) ||
        isMeterMachineSilent(minutesSince(snap.lastData, now))
      ) {
        byMachineId.set(machineId, {
          ...snap,
          physicalStatus: "stopped",
          notRunningSince: snap.notRunningSince ?? snap.lastData,
          machineSilent: true
        });
      }
    }

    if (remainingResult.status === "fulfilled") {
      for (const raw of normalizeArray(remainingResult.value)) {
        const row = asRecord(raw);
        const workOrder = normalizeMeterWorkOrder(
          pickField(row, "Index_", "index_")
        );
        if (!workOrder) continue;
        const machinesRaw = pickField(row, "Machines", "machines");
        const machineIds = String(machinesRaw ?? "")
          .split(",")
          .map((s) => normalizeMeterMachineId(s))
          .filter(Boolean);
        for (const machineId of machineIds) {
          if (machineId.includes("99")) continue;
          const existing = byMachineId.get(machineId);
          const qrMissing = existing?.qrMissing ?? false;
          byMachineId.set(machineId, {
            machineId,
            physicalStatus: existing?.physicalStatus ?? "unknown",
            workOrder: qrMissing ? null : (existing?.workOrder ?? workOrder),
            qrMissing,
            notRunningSince: existing?.notRunningSince ?? null,
            lastSeen: existing?.lastSeen ?? null,
            lastData: existing?.lastData ?? null,
            machineSilent: existing?.machineSilent ?? false
          });
        }
      }
    } else {
      logger.warn("MachineMeter remaining fetch failed", {
        error:
          remainingResult.reason instanceof Error
            ? remainingResult.reason.message
            : String(remainingResult.reason)
      });
    }

    const available =
      boardResult.status === "fulfilled" ||
      statusLogFulfilled ||
      remainingResult.status === "fulfilled";

    return { byMachineId, available };
  } catch (err) {
    logger.warn("MachineMeter snapshot failed (fail open)", {
      error: err instanceof Error ? err.message : String(err)
    });
    return { byMachineId: new Map(), available: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Lookup by workCenter.name (case-insensitive). */
export function meterSnapshotForWorkCenterName(
  snapshot: MeterShopSnapshot,
  workCenterName: string | null | undefined
): MeterMachineSnapshot | null {
  const id = normalizeMeterMachineId(workCenterName);
  if (!id) return null;
  return snapshot.byMachineId.get(id) ?? null;
}
