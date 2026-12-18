/**
 * MachineMeter → Carbon production sync, every 5 minutes.
 *
 * 1. In-progress work orders come from MachineMeter `IndexRemaining`
 *    (`40020-1#T` = order 40020-1, segment T). Orders are validated against
 *    MIS (`getMIS`); misreads like `4p900` are skipped and reported.
 * 2. One item + job per order, one job operation per segment that actually
 *    shows up (#T / #C / #CM / #SH …). CM depends on the other segments.
 * 3. One `productionQuantity` per machine + date + shift + index from the
 *    per-shift Meter history, keyed in `notes`, so re-runs never double count
 *    and a growing current shift is updated in place.
 * 3b. 报数 rows (`BS|…`, written once a day by baoshu-sync): a shift 报数 has
 *    reported keeps 报数's good quantity and its meter row is dropped; other
 *    shifts count meter cycles × 报数's cavity for that machine + operation
 *    (MachineMeter's own cavity is wrong on C machines).
 * 3c. Each T / C operation without a tool gets its mold (a Tool item): MIS
 *    管模 / 盖模 first, else the mold 报数 last reported for it.
 * 3d. The operation name shows its mold and the mold's 穴数 custom field.
 *
 * 4. Machine run records: every running stretch in MachineMeter's status log
 *    (status 1, from its real start to the next non-running change) since the
 *    machine scanned its current index becomes one `productionEvent` (type
 *    Machine, notes "MM") on that operation. These feed Carbon's own Work
 *    Center Utilization and MTBF. Only rows this sync created are touched.
 * 5. Operation machine time = cycle time ÷ cavities (Seconds/Piece), so the
 *    scheduler has real durations.
 *
 * 6. Switching order finishes the previous one: every open operation this sync
 *    created on a machine whose current index is different is marked Done; if
 *    the machine goes back to it, it reopens. When that closes a job's last
 *    operation the job is set Completed FIRST, so `sync_finish_job_operation`
 *    returns early instead of receiving the quantity into inventory (inventory
 *    is not in use yet).
 *
 * `targetQuantity` stays NULL, so the quantity interceptor never auto-completes
 * an operation on quantity — only the order-switch rule above finishes work.
 */
import { getCarbonServiceRole } from "@carbon/auth/client.server";
import {
  MACHINE_METER_API_BASE_URL,
  MACHINE_METER_API_TIMEOUT_MS
} from "@carbon/env";
import { inngest } from "../../client";

const ACTIVE_WINDOW_DAYS = 2;
export const SYSTEM_USER = "system";
const NOTE_PREFIX = "MM";
export const BAOSHU_NOTE_PREFIX = "BS";
// Kong answers 502 once a PostgREST URL gets too long — chunk `in.(...)`.
const IN_CHUNK = 40;
// PostgREST returns at most this many rows per request.
const PAGE_SIZE = 1000;
const ASSEMBLY_SEGMENT = "CM";
const CAP_SEGMENT = "C";
/**
 * Cap stock: an order's caps are their own item (`<order>#C`, the cap index
 * the machines scan), received into this storage unit from 报数 (baoshu-sync)
 * and picked onto the order's job.
 */
export const CAP_STORAGE_UNIT = "盖子仓";
export const capItemId = (order: string) => `${order}#${CAP_SEGMENT}`;
// Fallback when the machine has no linked process in Carbon.
const SEGMENT_PROCESS: Record<string, string> = {
  T: "T 管机",
  C: "C 盖机",
  CM: "CM 组装",
  SH: "SH 设备",
  FM: "FM 设备",
  F: "FM 设备"
};
// Max machine cycles one shift can plausibly report; above this the counter
// glitched (C9 once reported 40,004,154). Observed p99: T 1.4k, C 1.8k,
// SH 6.6k, CM 11.6k.
export const SHIFT_CYCLE_LIMIT: Record<string, number> = {
  T: 3000,
  C: 4000,
  SH: 15000,
  CM: 20000
};
export const DEFAULT_SHIFT_CYCLE_LIMIT = 20000;
// A board / machine silent this long is no longer running (same idea as /shop).
const SILENT_AFTER_MINUTES = 15;
const STATUS_LOG_CONCURRENCY = 16;
const INDEX_RE = /^(?<order>[0-9A-Za-z][0-9A-Za-z-]*)#(?<segment>[A-Z]+)$/;

type RemainingRow = {
  index_: string | null;
  total: number | null;
  produced: number | null;
  last_updated_time: string | null;
  machines: string | null;
};
type HistoryRow = {
  machine: string;
  date_: string;
  shift_: number;
  count_: number | null;
  quantity: number | null;
};
type ShiftRow = {
  machine: string | null;
  index_: string | null;
  datetime_: string | null;
  machine_status: string | null;
  cycle_time: number | null;
  cavities: number | null;
  last_updated_time: string | null;
  /** When the board scanned the current index. */
  scanned_since: string | null;
};
type BoardRow = { machine: string | null; datetime_: string | null; last_heartbeat: string | null };
type StatusLogRow = { datetime_: string | null; machine_status: string | number | null };
type MisRow = Record<string, string | number | null>;
type Segment = {
  index: string;
  machine: string | null;
  total: number;
  produced: number;
};
type Unassigned = { index: string | null; machine: string | null; produced: number; reason: string };

export function parseIndex(index: string | null | undefined) {
  const groups = INDEX_RE.exec(index ?? "")?.groups;
  const order = groups?.order;
  const segment = groups?.segment;
  return order && segment ? { order, segment } : null;
}

export function first<T>(rows: T[] | null | undefined, label: string): T {
  const row = rows?.[0];
  if (row === undefined) throw new Error(`${label}: no row returned`);
  return row;
}

export function chunk<T>(values: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

/** Service-role table access that throws on error, shared by the sync jobs. */
export function carbonQueries() {
  const client = getCarbonServiceRole();
  const table = (name: string) => (client.from as any)(name);
  const must = async <T>(label: string, query: PromiseLike<{ data: T; error: any }>) => {
    const { data, error } = await query;
    if (error) throw new Error(`${label}: ${error.message ?? JSON.stringify(error)}`);
    return data;
  };
  const selectIn = async <T>(
    label: string,
    values: string[],
    build: (part: string[]) => PromiseLike<{ data: T[] | null; error: any }>
  ) => {
    const rows: T[] = [];
    for (const part of chunk([...new Set(values)])) {
      rows.push(...((await must(label, build(part))) ?? []));
    }
    return rows;
  };
  // Every row of an ordered query, a page at a time.
  const selectAll = async <T>(label: string, build: () => any) => {
    const rows: T[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const page = (await must<T[]>(label, build().range(from, from + PAGE_SIZE - 1))) ?? [];
      rows.push(...page);
      if (page.length < PAGE_SIZE) return rows;
    }
  };
  return { table, must, selectIn, selectAll };
}

function clean(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

// The MIS field naming the mold each segment runs on.
const MIS_MOLD_FIELD: Record<string, string> = { T: "TubeMoldNum", C: "CapMoldNum" };

/**
 * Mold numbers as Tool items spell them: `VF3503(G)` → `VF3503`, 报数's
 * free-typed `c 4854` → `C4854`, a bare `3535` → `C3535`.
 */
export function moldCode(raw: string | null | undefined): string | null {
  const code = (raw ?? "").replace(/\(.*?\)/g, "").replace(/\s+/g, "").toUpperCase();
  if (!code) return null;
  return /^\d+$/.test(code) ? `C${code}` : code;
}

function itemName(order: string, mis: MisRow) {
  const size = [clean(mis.TubeDiameter), clean(mis.Status_TubeLength)]
    .filter(Boolean)
    .join("×");
  const tube = [size, clean(mis.Status_Color_R)].filter(Boolean).join(" ");
  const cap = [clean(mis.Status_CapMold), clean(mis.Status_OColor)]
    .filter(Boolean)
    .join(" ");
  const parts = [tube, cap ? `盖 ${cap}` : null].filter(Boolean);
  return parts.length ? parts.join(" · ").slice(0, 200) : order;
}

function itemDescription(mis: MisRow) {
  const fields: [string, string][] = [
    ["标签", "Status_Label_R"],
    ["管材", "Status_Material_R"],
    ["管模", "TubeMoldNum"],
    ["盖模", "CapMoldNum"],
    ["盖材", "Cap_Status_Material_R"],
    ["盖色", "Cap_Status_Color_R"],
    ["孔径", "Status_Orifice_R"]
  ];
  return (
    fields
      .filter(([, key]) => clean(mis[key]))
      .map(([label, key]) => `${label} ${clean(mis[key])}`)
      .join("；") || null
  );
}

function capItemName(order: string, mis: MisRow | undefined) {
  const cap = mis
    ? [clean(mis.CapMoldNum) ?? clean(mis.Status_CapMold), clean(mis.Cap_Status_Color_R) ?? clean(mis.Status_OColor)]
        .filter(Boolean)
        .join(" ")
    : "";
  return [`${order} 盖`, cap].filter(Boolean).join(" · ").slice(0, 200);
}

/**
 * 管材 goes on the tube (T) operation, 盖材 on the cap (C) operation. Blends
 * like `CAP PCR-P+8%6502` use the base resin before `+` as the material; the
 * additive stays in the description. Labels are not materials here.
 */
function jobMaterialsFromMis(mis: MisRow) {
  const out: { code: string; segment: string; description: string }[] = [];
  const add = (raw: unknown, colorRaw: unknown, segment: string, kind: string) => {
    const text = clean(raw);
    if (!text) return;
    const [base, ...additives] = text.split("+").map((part) => part.trim());
    if (!base) return;
    const color = clean(colorRaw);
    const description = [
      `${kind} ${base}`,
      ...additives.filter(Boolean).map((a) => `+${a}`),
      color
    ]
      .filter(Boolean)
      .join(" · ");
    out.push({ code: base, segment, description });
  };
  add(mis.Status_Material_R, mis.Status_Color_R, "T", "管材");
  add(mis.Cap_Status_Material_R, clean(mis.Cap_Status_Color_R) ?? mis.Status_OColor, "C", "盖材");
  return out;
}

function jobQuantity(mis: MisRow, segments: Record<string, Segment>) {
  const spec = Number(String(mis.Spec_QTY ?? "").replace(/,/g, ""));
  if (Number.isFinite(spec) && spec > 0) return spec;
  return Math.max(0, ...Object.values(segments).map((s) => s.total));
}

export async function meterGet<T>(path: string, params?: Record<string, string>): Promise<T> {
  const base = MACHINE_METER_API_BASE_URL?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("MACHINE_METER_API_BASE_URL is not set");
  const url = new URL(`${base}/api${path}`);
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, value);
  }
  const timeout = Number(MACHINE_METER_API_TIMEOUT_MS) || 8000;
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout * 4) });
  if (!response.ok) {
    throw new Error(`MachineMeter ${path} returned ${response.status}`);
  }
  return (await response.json()) as T;
}

/**
 * Running stretches (status 1) from a machine's MachineMeter status log, with
 * their real start / end. The last stretch stays open (end null) while the
 * machine still runs; a silent board, or a live board whose machine sends no
 * data, ends it at the last data it sent.
 */
function runningStretches(
  log: StatusLogRow[],
  board: BoardRow | undefined,
  now: number
): { start: number; end: number | null }[] {
  const changes = log
    .map((row) => ({
      time: Date.parse(row.datetime_ ?? ""),
      running: String(row.machine_status ?? "").trim() === "1"
    }))
    .filter((row) => Number.isFinite(row.time))
    .sort((a, b) => a.time - b.time);

  const out: { start: number; end: number | null }[] = [];
  for (const change of changes) {
    const open = out.at(-1);
    if (change.running && (!open || open.end !== null)) out.push({ start: change.time, end: null });
    if (!change.running && open && open.end === null) open.end = change.time;
  }

  const open = out.at(-1);
  if (open && open.end === null) {
    const silent = (t: number) => Number.isFinite(t) && now - t > SILENT_AFTER_MINUTES * 60 * 1000;
    const lastHeartbeat = Date.parse(board?.last_heartbeat ?? "");
    const lastData = Date.parse(board?.datetime_ ?? "");
    if (silent(lastData) || (!Number.isFinite(lastData) && silent(lastHeartbeat))) {
      open.end = Math.max(open.start, Number.isFinite(lastData) ? lastData : lastHeartbeat);
    }
  }
  return out;
}

async function syncProduction(logger: { info: (...args: unknown[]) => void }) {
  const { table, must, selectIn, selectAll } = carbonQueries();
  const stats: Record<string, number> = {};
  const bump = (key: string, by = 1) => {
    stats[key] = (stats[key] ?? 0) + by;
  };
  const unassigned: Unassigned[] = [];

  const companyId = first(
    await must<{ id: string }[]>("company", table("company").select("id")),
    "company"
  ).id;
  const location = first(
    await must<{ id: string; timezone: string | null }[]>(
      "location",
      table("location").select("id, timezone").eq("companyId", companyId).limit(1)
    ),
    "location"
  );
  const locationId = location.id;
  const timeZone = location.timezone || "America/Toronto";
  const localDate = (offsetDays: number) =>
    new Intl.DateTimeFormat("en-CA", { timeZone }).format(
      new Date(Date.now() - offsetDays * 24 * 60 * 60 * 1000)
    );

  // 1. Active indexes grouped by order.
  const since = Date.now() - ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const orders = new Map<string, Record<string, Segment>>();
  for (const row of await meterGet<RemainingRow[]>("/postgres/machine/getPostgresRemaining")) {
    if (!row.last_updated_time || Date.parse(row.last_updated_time) < since) continue;
    const parsed = parseIndex(clean(row.index_));
    const machine = clean((row.machines ?? "").split(",")[0]);
    if (!parsed) {
      unassigned.push({ index: row.index_, machine, produced: row.produced ?? 0, reason: "工单号格式不对" });
      continue;
    }
    const segments = orders.get(parsed.order) ?? {};
    segments[parsed.segment] = {
      index: clean(row.index_)!,
      machine,
      total: row.total ?? 0,
      produced: row.produced ?? 0
    };
    orders.set(parsed.order, segments);
  }

  // 2. Reference data.
  const orderIds = [...orders.keys()];
  const workCenters = new Map(
    (
      await must<{ id: string; name: string }[]>(
        "workCenter",
        table("workCenter").select("id, name").eq("companyId", companyId).eq("active", true)
      )
    ).map((wc) => [wc.name.toUpperCase(), wc])
  );
  const processes = new Map(
    (
      await must<{ id: string; name: string }[]>(
        "process",
        table("process").select("id, name").eq("companyId", companyId)
      )
    ).map((p) => [p.name, p.id])
  );
  const wcProcess = new Map<string, string>();
  for (const link of await must<{ workCenterId: string; processId: string }[]>(
    "workCenterProcess",
    table("workCenterProcess").select("workCenterId, processId").eq("companyId", companyId)
  )) {
    if (!wcProcess.has(link.workCenterId)) wcProcess.set(link.workCenterId, link.processId);
  }
  const existingItems = new Map(
    (
      await selectIn<{ id: string; readableId: string }>("item", orderIds, (part) =>
        table("item").select("id, readableId").eq("companyId", companyId).in("readableId", part)
      )
    ).map((i) => [i.readableId, i.id])
  );
  const existingJobs = new Map(
    (
      await selectIn<{ id: string; jobId: string; quantity: number | null }>("job", orderIds, (part) =>
        table("job").select("id, jobId, quantity").eq("companyId", companyId).in("jobId", part)
      )
    ).map((j) => [j.jobId, j])
  );
  const jobIds = [...existingJobs.values()].map((j) => j.id);
  const existingOps = new Map<string, Map<string, { id: string; workCenterId: string | null }>>();
  for (const op of await selectIn<{ id: string; jobId: string; description: string | null; workCenterId: string | null }>(
    "jobOperation",
    jobIds,
    (part) => table("jobOperation").select("id, jobId, description, workCenterId").in("jobId", part)
  )) {
    const parsed = parseIndex((op.description ?? "").split(" · ").pop());
    if (!parsed) continue;
    const ops = existingOps.get(op.jobId) ?? new Map();
    ops.set(parsed.segment, op);
    existingOps.set(op.jobId, ops);
  }
  const makeMethods = new Map(
    (
      await selectIn<{ id: string; jobId: string }>("jobMakeMethod", jobIds, (part) =>
        table("jobMakeMethod").select("id, jobId").is("parentMaterialId", null).in("jobId", part)
      )
    ).map((m) => [m.jobId, m.id])
  );
  const jobsWithMaterials = new Set(
    (
      await selectIn<{ jobId: string }>("jobMaterial", jobIds, (part) =>
        table("jobMaterial").select("jobId").eq("createdBy", SYSTEM_USER).in("jobId", part)
      )
    ).map((m) => m.jobId)
  );
  const materialItems = new Map<string, string>(); // readableId → item id
  const capItems = new Map(
    (
      // Every order: a job keeps its C operation after the cap index goes idle.
      await selectIn<{ id: string; readableId: string }>(
        "cap item",
        orderIds.map(capItemId),
        (part) => table("item").select("id, readableId").eq("companyId", companyId).in("readableId", part)
      )
    ).map((i) => [i.readableId, i.id])
  );
  const jobsWithCap = new Set(
    (
      await selectIn<{ jobId: string }>("cap jobMaterial", [...capItems.values()], (part) =>
        table("jobMaterial").select("jobId").in("itemId", part)
      )
    ).map((m) => m.jobId)
  );
  const capStorageUnitId =
    (
      await must<{ id: string }[]>(
        "cap storageUnit",
        table("storageUnit")
          .select("id")
          .eq("companyId", companyId)
          .eq("locationId", locationId)
          .eq("name", CAP_STORAGE_UNIT)
          .limit(1)
      )
    )[0]?.id ?? null;

  // 3. Items, jobs, operations, dependencies, MIS materials.
  const opByIndex = new Map<string, string>();
  for (const [order, segments] of [...orders.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    let itemId = existingItems.get(order);
    let job = existingJobs.get(order);
    let mis: MisRow | undefined;

    if (!itemId || !job) {
      // MIS only for orders Carbon does not know yet (or still lacking materials).
      mis = (await meterGet<MisRow[]>("/details/getMIS", { index: order }))[0];
      if (!mis) {
        for (const seg of Object.values(segments)) {
          unassigned.push({ index: seg.index, machine: seg.machine, produced: seg.produced, reason: "MIS 查不到该订单" });
        }
        continue;
      }
      if (!itemId) {
        const items = await must<{ id: string }[]>(
          "insert item",
          table("item")
            .insert({
              readableId: order,
              revision: "0",
              name: itemName(order, mis),
              description: itemDescription(mis),
              type: "Part",
              replenishmentSystem: "Make",
              defaultMethodType: "Make to Order",
              itemTrackingType: "Inventory",
              unitOfMeasureCode: "EA",
              active: true,
              companyId,
              createdBy: SYSTEM_USER
            })
            .select("id")
        );
        await must("insert part", table("part").insert({ id: order, companyId, createdBy: SYSTEM_USER }));
        itemId = first(items, "insert item").id;
        bump("items created");
      }
      if (!job) {
        job = first(await must<{ id: string; jobId: string; quantity: number | null }[]>(
          "insert job",
          table("job")
            .insert({
              jobId: order,
              itemId,
              unitOfMeasureCode: "EA",
              locationId,
              status: "In Progress",
              quantity: jobQuantity(mis, segments),
              releasedDate: new Date().toISOString(),
              companyId,
              createdBy: SYSTEM_USER
            })
            .select("id, jobId, quantity")
        ), "insert job");
        bump("jobs created");
      }
    }

    let makeMethodId = makeMethods.get(job!.id);
    if (!makeMethodId) {
      // The job insert interceptor creates the top-level make method.
      makeMethodId = first(
        await must<{ id: string }[]>(
          "jobMakeMethod",
          table("jobMakeMethod").select("id").eq("jobId", job!.id).is("parentMaterialId", null)
        ),
        "jobMakeMethod"
      ).id;
    }

    const ops = existingOps.get(job!.id) ?? new Map<string, { id: string; workCenterId: string | null }>();
    const created: string[] = [];
    const ordered = Object.entries(segments).sort(
      ([a], [b]) => Number(a === ASSEMBLY_SEGMENT) - Number(b === ASSEMBLY_SEGMENT)
    );
    for (const [segment, seg] of ordered) {
      const wc = workCenters.get((seg.machine ?? "").toUpperCase());
      const existing = ops.get(segment);
      if (existing) {
        opByIndex.set(seg.index, existing.id);
        if (wc && existing.workCenterId !== wc.id) {
          await must("move operation", table("jobOperation").update({ workCenterId: wc.id }).eq("id", existing.id));
        }
        continue;
      }
      const processId = (wc && wcProcess.get(wc.id)) || processes.get(SEGMENT_PROCESS[segment] ?? "");
      if (!processId) {
        unassigned.push({ index: seg.index, machine: seg.machine, produced: seg.produced, reason: "找不到对应工序" });
        continue;
      }
      const assembly = segment === ASSEMBLY_SEGMENT;
      const ops_ = await must<{ id: string }[]>(
        "insert jobOperation",
        table("jobOperation")
          .insert({
            jobId: job!.id,
            jobMakeMethodId: makeMethodId,
            order: assembly ? 2 : 1,
            operationOrder: assembly ? "After Previous" : "With Previous",
            operationType: assembly ? "Assembly" : "Process",
            processId,
            workCenterId: wc?.id ?? null,
            description: `${SEGMENT_PROCESS[segment] ?? segment} · ${seg.index}`,
            operationQuantity: seg.total,
            // NULL, not 0: boards show `targetQuantity ?? operationQuantity`,
            // and the quantity interceptor only auto-completes when target > 0.
            targetQuantity: null,
            status: "In Progress",
            companyId,
            createdBy: SYSTEM_USER
          })
          .select("id")
      );
      const op = first(ops_, "insert jobOperation");
      ops.set(segment, { id: op.id, workCenterId: wc?.id ?? null });
      opByIndex.set(seg.index, op.id);
      created.push(segment);
      bump("operations created");
    }

    // CM depends on every other segment of the order.
    const assembly = ops.get(ASSEMBLY_SEGMENT);
    if (assembly && created.length) {
      const deps = [...ops.entries()]
        .filter(([segment]) => segment !== ASSEMBLY_SEGMENT)
        .filter(([segment]) => created.includes(segment) || created.includes(ASSEMBLY_SEGMENT))
        .map(([, op]) => ({ operationId: assembly.id, dependsOnId: op.id, jobId: job!.id, companyId }));
      if (deps.length) await must("insert dependencies", table("jobOperationDependency").insert(deps));
    }

    // MIS materials → the job's 原材料 list, on the operation that uses them.
    // Quantity stays 0: MIS has no usage per piece, and 0 keeps MRP / picking
    // from asking for stock until the warehouse is set up.
    if (!jobsWithMaterials.has(job!.id)) {
      mis ??= (await meterGet<MisRow[]>("/details/getMIS", { index: order }))[0];
      const wanted = mis ? jobMaterialsFromMis(mis) : [];
      const codes = wanted.map((m) => m.code).filter((code) => !materialItems.has(code));
      for (const row of await selectIn<{ id: string; readableId: string }>("material items", codes, (part) =>
        table("item").select("id, readableId").eq("companyId", companyId).in("readableId", part)
      )) {
        materialItems.set(row.readableId, row.id);
      }
      const rows: Record<string, unknown>[] = [];
      for (const [i, material] of wanted.entries()) {
        let materialItemId = materialItems.get(material.code);
        if (!materialItemId) {
          materialItemId = first(
            await must<{ id: string }[]>(
              "insert material item",
              table("item")
                .insert({
                  readableId: material.code,
                  revision: "0",
                  name: material.code,
                  type: "Material",
                  replenishmentSystem: "Buy",
                  defaultMethodType: "Pull from Inventory",
                  itemTrackingType: "Inventory",
                  unitOfMeasureCode: "EA",
                  active: true,
                  companyId,
                  createdBy: SYSTEM_USER
                })
                .select("id")
            ),
            "insert material item"
          ).id;
          await must(
            "insert material",
            table("material").insert({ id: material.code, companyId, createdBy: SYSTEM_USER })
          );
          materialItems.set(material.code, materialItemId);
          bump("material items created");
        }
        rows.push({
          jobId: job!.id,
          jobMakeMethodId: makeMethodId,
          jobOperationId: ops.get(material.segment)?.id ?? null,
          itemId: materialItemId,
          itemType: "Material",
          methodType: "Pull from Inventory",
          order: i + 1,
          description: material.description,
          quantity: 0,
          unitOfMeasureCode: "EA",
          companyId,
          createdBy: SYSTEM_USER
        });
      }
      if (rows.length) {
        await must("insert jobMaterial", table("jobMaterial").insert(rows));
        bump("job materials added", rows.length);
      }
    }

    // Caps: the order's cap item, and the job pulls one cap per piece from
    // 盖子仓 on the operation that puts the cap on (CM, else the tube line).
    if (ops.get(CAP_SEGMENT)) {
      const readableId = capItemId(order);
      let capItem = capItems.get(readableId);
      if (!capItem) {
        mis ??= (await meterGet<MisRow[]>("/details/getMIS", { index: order }))[0];
        capItem = first(
          await must<{ id: string }[]>(
            "insert cap item",
            table("item")
              .insert({
                readableId,
                revision: "0",
                name: capItemName(order, mis),
                description: mis ? itemDescription(mis) : null,
                type: "Part",
                replenishmentSystem: "Make",
                defaultMethodType: "Pull from Inventory",
                itemTrackingType: "Inventory",
                unitOfMeasureCode: "EA",
                active: true,
                companyId,
                createdBy: SYSTEM_USER
              })
              .select("id")
          ),
          "insert cap item"
        ).id;
        await must("insert cap part", table("part").insert({ id: readableId, companyId, createdBy: SYSTEM_USER }));
        if (capStorageUnitId) {
          await must(
            "insert cap pickMethod",
            table("pickMethod").upsert(
              { itemId: capItem, locationId, defaultStorageUnitId: capStorageUnitId, companyId, createdBy: SYSTEM_USER },
              { onConflict: "itemId,locationId" }
            )
          );
        }
        capItems.set(readableId, capItem);
        bump("cap items created");
      }
      if (!jobsWithCap.has(job!.id)) {
        const consumer = ops.get(ASSEMBLY_SEGMENT) ?? ops.get("T");
        await must(
          "insert cap jobMaterial",
          table("jobMaterial").insert({
            jobId: job!.id,
            jobMakeMethodId: makeMethodId,
            jobOperationId: consumer?.id ?? null,
            itemId: capItem,
            itemType: "Part",
            methodType: "Pull from Inventory",
            order: 100,
            description: `盖 ${readableId}`,
            quantity: 1,
            estimatedQuantity: Number(job!.quantity) || 0,
            unitOfMeasureCode: "EA",
            storageUnitId: capStorageUnitId,
            companyId,
            createdBy: SYSTEM_USER
          })
        );
        jobsWithCap.add(job!.id);
        bump("cap materials added");
      }
    }
  }

  // 3b. From the 报数 rows: shifts already reported (operation + machine + date
  // + shift) so the meter never counts them a second time, and the latest
  // reported cavity per operation + machine.
  const reportedShift = (opId: string, machine: string, date: string, shift: string | number) =>
    `${opId}|${machine.toUpperCase()}|${date}|${shift}`;
  const reportedShifts = new Set<string>();
  const reportedCavity = new Map<string, { date: string; cavity: number }>();
  const reportedMold = new Map<string, { date: string; mold: string }>();
  for (const part of chunk([...new Set(opByIndex.values())], 10)) {
    for (const row of await selectAll<{ jobOperationId: string; notes: string }>("baoshu coverage", () =>
      table("productionQuantity")
        .select("id, jobOperationId, notes")
        .eq("type", "Production")
        .like("notes", `${BAOSHU_NOTE_PREFIX}|%`)
        .in("jobOperationId", part)
        .order("id")
    )) {
      const [, , machine, date, shift] = row.notes.split(" · ")[0]!.split("|");
      if (!machine || !date || !shift) continue;
      reportedShifts.add(reportedShift(row.jobOperationId, machine, date, shift));
      const cavity = Number(/穴数 (\d+)/.exec(row.notes)?.[1]);
      const opMachine = `${row.jobOperationId}|${machine.toUpperCase()}`;
      if (cavity > 0 && date >= (reportedCavity.get(opMachine)?.date ?? "")) {
        reportedCavity.set(opMachine, { date, cavity });
      }
      const mold = row.notes
        .split(" · ")
        .find((field) => field.startsWith("模具 "))
        ?.slice("模具 ".length);
      if (mold && date >= (reportedMold.get(row.jobOperationId)?.date ?? "")) {
        reportedMold.set(row.jobOperationId, { date, mold });
      }
    }
  }

  // 3c. Molds: an operation with no tool yet gets the order's mold from MIS
  // (管模 on T, 盖模 on C), else the mold 报数 last reported for it. Only
  // molds that exist as Tool items are attached; tools set by hand are kept.
  const opsWithTool = new Set(
    (
      await selectIn<{ operationId: string }>("jobOperationTool", [...opByIndex.values()], (part) =>
        table("jobOperationTool").select("operationId").in("operationId", part)
      )
    ).map((t) => t.operationId)
  );
  const needMold = [...opByIndex.entries()].filter(
    ([index, opId]) => !opsWithTool.has(opId) && MIS_MOLD_FIELD[parseIndex(index)!.segment]
  );
  if (needMold.length) {
    const tools = new Map(
      (
        await selectAll<{ id: string; readableId: string }>("tools", () =>
          table("item").select("id, readableId").eq("companyId", companyId).eq("type", "Tool").order("id")
        )
      ).map((t) => [t.readableId.toUpperCase(), t.id])
    );
    const misByOrder = new Map<string, MisRow | undefined>();
    const unknownMolds = new Set<string>();
    const rows: Record<string, unknown>[] = [];
    for (const [index, opId] of needMold) {
      const { order, segment } = parseIndex(index)!;
      if (!misByOrder.has(order)) {
        misByOrder.set(order, (await meterGet<MisRow[]>("/details/getMIS", { index: order }))[0]);
      }
      const candidates = [
        clean(misByOrder.get(order)?.[MIS_MOLD_FIELD[segment]!]),
        reportedMold.get(opId)?.mold
      ];
      const code = candidates.map(moldCode).find((c) => c && tools.has(c));
      if (code) {
        rows.push({ operationId: opId, toolId: tools.get(code), quantity: 1, companyId, createdBy: SYSTEM_USER });
      } else {
        for (const code of candidates.map(moldCode)) if (code) unknownMolds.add(code);
      }
    }
    if (rows.length) {
      await must("insert jobOperationTool", table("jobOperationTool").insert(rows));
      bump("molds attached", rows.length);
    }
    if (unknownMolds.size) logger.info("molds not in Carbon", { molds: [...unknownMolds].sort() });
  }

  // 3d. Operation name carries its mold and the mold's 穴数 so the job, the
  // schedule and the MES show them: `T 管机 · 模具 C3519 · 8穴 · 40020-1#T`.
  // The index stays last — every reader takes it with `.split(" · ").pop()`.
  const opIds = [...new Set(opByIndex.values())];
  const moldByOp = new Map<string, string>();
  const opTools = await selectIn<{ operationId: string; toolId: string }>("jobOperationTool", opIds, (part) =>
    table("jobOperationTool").select("operationId, toolId").in("operationId", part).order("createdAt")
  );
  const toolItems = new Map(
    (
      await selectIn<{ id: string; readableId: string }>("tool items", opTools.map((t) => t.toolId), (part) =>
        table("item").select("id, readableId").in("id", part)
      )
    ).map((i) => [i.id, i.readableId])
  );
  const cavityField = (
    await must<{ id: string }[]>(
      "cavity field",
      table("customField").select("id").eq("companyId", companyId).eq("table", "tool").eq("name", "穴数")
    )
  )[0]?.id;
  const cavityByTool = new Map<string, string>();
  if (cavityField) {
    for (const tool of await selectIn<{ id: string; customFields: Record<string, unknown> | null }>(
      "tool cavity",
      [...toolItems.values()],
      (part) => table("tool").select("id, customFields").eq("companyId", companyId).in("id", part)
    )) {
      const cavity = clean(tool.customFields?.[cavityField]);
      if (cavity) cavityByTool.set(tool.id, cavity);
    }
  }
  for (const { operationId, toolId } of opTools) {
    const mold = toolItems.get(toolId);
    if (!mold || moldByOp.has(operationId)) continue;
    const cavity = cavityByTool.get(mold);
    moldByOp.set(operationId, cavity ? `模具 ${mold} · ${cavity}穴` : `模具 ${mold}`);
  }
  for (const op of await selectIn<{ id: string; description: string | null }>("operation names", opIds, (part) =>
    table("jobOperation").select("id, description").in("id", part)
  )) {
    const fields = (op.description ?? "").split(" · ");
    const index = fields.pop();
    if (!index || !parseIndex(index)) continue;
    const mold = moldByOp.get(op.id);
    const name = [fields[0], mold, index].filter(Boolean).join(" · ");
    if (name !== op.description) {
      await must("rename operation", table("jobOperation").update({ description: name }).eq("id", op.id));
      bump("operation names updated");
    }
  }

  // 4. Per-shift quantities. Notes = key, plus ` · 穴数 N（报数）` when the
  // count uses 报数's cavity.
  const existingPq = new Map<string, { id: string; quantity: number; notes: string }>();
  const meterRowsToDelete: string[] = [];
  for (const pq of await selectIn<{ id: string; quantity: number; notes: string }>(
    "productionQuantity",
    [...opByIndex.values()],
    (part) =>
      table("productionQuantity")
        .select("id, quantity, notes")
        .like("notes", `${NOTE_PREFIX}|%`)
        .in("jobOperationId", part)
  )) {
    const key = pq.notes.split(" · ")[0]!;
    // Two overlapping runs once inserted the same shift twice; keep one.
    if (existingPq.has(key)) meterRowsToDelete.push(pq.id);
    else existingPq.set(key, pq);
  }

  const inserts: Record<string, unknown>[] = [];
  let replacedByBaoshu = 0;
  for (const [index, jobOperationId] of opByIndex) {
    const limit = SHIFT_CYCLE_LIMIT[parseIndex(index)!.segment] ?? DEFAULT_SHIFT_CYCLE_LIMIT;
    for (const row of await meterGet<HistoryRow[]>("/postgres/machine/getIndexHistoricRecord", { index })) {
      // Meter dates are local midnight stored as UTC — the UTC date is the local one.
      const date = row.date_.slice(0, 10);
      const key = `${NOTE_PREFIX}|${row.machine}|${date}|${row.shift_}|${index}`;
      if (reportedShifts.has(reportedShift(jobOperationId, row.machine, date, row.shift_))) {
        const reported = existingPq.get(key);
        if (reported) {
          meterRowsToDelete.push(reported.id);
          replacedByBaoshu++;
        }
        continue;
      }
      const cavity = reportedCavity.get(`${jobOperationId}|${row.machine.toUpperCase()}`)?.cavity;
      const quantity = cavity && (row.count_ ?? 0) > 0 ? row.count_! * cavity : (row.quantity ?? 0);
      if (quantity <= 0) continue;
      const notes = cavity ? `${key} · 穴数 ${cavity}（报数）` : key;
      if ((row.count_ ?? 0) > limit) {
        unassigned.push({ index, machine: row.machine, produced: quantity, reason: `单班产量异常：${key} 循环 ${row.count_} > ${limit}` });
        bump("shifts held (abnormal)");
        continue;
      }
      const current = existingPq.get(key);
      if (!current) {
        inserts.push({ jobOperationId, type: "Production", quantity, notes, companyId, createdBy: SYSTEM_USER });
        bump("quantity rows inserted");
        bump("quantity added", quantity);
      } else if (Number(current.quantity) !== quantity || current.notes !== notes) {
        await must(
          "update productionQuantity",
          table("productionQuantity")
            .update({ quantity, notes, updatedBy: SYSTEM_USER, updatedAt: new Date().toISOString() })
            .eq("id", current.id)
        );
        bump("quantity rows updated");
        bump("quantity added", quantity - Number(current.quantity));
      }
    }
  }
  for (const part of chunk(inserts, 200)) {
    await must("insert productionQuantity", table("productionQuantity").insert(part));
  }
  for (const part of chunk(meterRowsToDelete)) {
    await must("delete meter rows", table("productionQuantity").delete().in("id", part));
  }
  if (replacedByBaoshu) bump("meter shifts replaced by baoshu", replacedByBaoshu);
  if (meterRowsToDelete.length > replacedByBaoshu) {
    bump("duplicate meter rows removed", meterRowsToDelete.length - replacedByBaoshu);
  }

  // 5. Machine run records + operation times from the newest shift row per machine.
  const latestByMachine = new Map<string, ShiftRow>();
  for (const date of [localDate(1), localDate(0)]) {
    for (const row of await meterGet<ShiftRow[]>("/postgres/machine/getMeterByDate", { date })) {
      const machine = clean(row.machine)?.toUpperCase();
      if (!machine || !row.datetime_) continue;
      const current = latestByMachine.get(machine);
      if (!current?.datetime_ || Date.parse(row.datetime_) >= Date.parse(current.datetime_)) {
        latestByMachine.set(machine, row);
      }
    }
  }

  const secondsPerPieceByOp = new Map<string, number>();
  const currentIndexByWorkCenter = new Map<string, string>();
  // Machine (upper-case name) → operation it is scanned on, and since when.
  const currentRun = new Map<string, { workCenterId: string; opId: string; since: number }>();
  const now = Date.now();
  for (const [machine, row] of latestByMachine) {
    const wc = workCenters.get(machine);
    const index = clean(row.index_);
    if (wc && index) currentIndexByWorkCenter.set(wc.id, index);
    const opId = opByIndex.get(index ?? "");
    if (!wc || !opId) continue;
    const since = Date.parse(row.scanned_since ?? "");
    currentRun.set(machine, { workCenterId: wc.id, opId, since: Number.isFinite(since) ? since : 0 });
    if ((row.cycle_time ?? 0) > 0 && (row.cavities ?? 0) > 0) {
      secondsPerPieceByOp.set(opId, Math.round((row.cycle_time! / row.cavities!) * 1000) / 1000);
    }
  }

  const nowIso = new Date().toISOString();
  const iso = (ms: number) => new Date(ms).toISOString();
  type RunEvent = { id: string; workCenterId: string | null; jobOperationId: string; startTime: string; endTime: string | null };
  const RUN_EVENT_COLUMNS = "id, workCenterId, jobOperationId, startTime, endTime";
  const openEvents = await must<RunEvent[]>(
    "open productionEvent",
    table("productionEvent")
      .select(RUN_EVENT_COLUMNS)
      .eq("companyId", companyId)
      .eq("createdBy", SYSTEM_USER)
      .eq("notes", NOTE_PREFIX)
      .is("endTime", null)
  );

  // Status log for every machine on a known operation or holding an open record.
  const nameByWorkCenter = new Map([...workCenters.values()].map((wc) => [wc.id, wc.name.toUpperCase()]));
  const machinesToRead = new Set(currentRun.keys());
  for (const event of openEvents) {
    const name = event.workCenterId ? nameByWorkCenter.get(event.workCenterId) : undefined;
    if (name) machinesToRead.add(name);
  }
  const boards = new Map(
    (await meterGet<BoardRow[]>("/postgres/machine/getPostgresCurrentBoardStatus")).map((board) => [
      clean(board.machine)?.toUpperCase() ?? "",
      board
    ])
  );
  const stretchesByMachine = new Map<string, { start: number; end: number | null }[]>();
  for (const part of chunk([...machinesToRead], STATUS_LOG_CONCURRENCY)) {
    const logs = await Promise.all(
      part.map((machine) =>
        meterGet<StatusLogRow[]>("/postgres/machine/getMachineStatusLog", { machine }).catch(() => null)
      )
    );
    part.forEach((machine, i) => {
      const log = logs[i];
      if (log) stretchesByMachine.set(machine, runningStretches(log, boards.get(machine), now));
    });
  }

  // Wanted records: running stretches since each machine scanned its order.
  const wanted: { run: { workCenterId: string; opId: string }; start: number; end: number | null }[] = [];
  for (const [machine, run] of currentRun) {
    const stretches = stretchesByMachine.get(machine);
    if (!stretches) continue; // status log unavailable — leave records as they are
    for (const stretch of stretches) {
      const start = Math.max(stretch.start, run.since);
      if (stretch.end !== null && stretch.end <= start) continue;
      wanted.push({ run, start, end: stretch.end });
    }
  }

  // Existing records per machine over its own wanted range (a quiet machine's
  // log can reach back weeks; at most ~100 records each, under PostgREST's cap).
  const oldestByWorkCenter = new Map<string, number>();
  for (const w of wanted) {
    const current = oldestByWorkCenter.get(w.run.workCenterId);
    if (current === undefined || w.start < current) oldestByWorkCenter.set(w.run.workCenterId, w.start);
  }
  const recentByWorkCenter = new Map<string, RunEvent[]>();
  for (const part of chunk([...oldestByWorkCenter], STATUS_LOG_CONCURRENCY)) {
    const results = await Promise.all(
      part.map(([workCenterId, oldest]) =>
        must<RunEvent[]>(
          "run records",
          table("productionEvent")
            .select(RUN_EVENT_COLUMNS)
            .eq("companyId", companyId)
            .eq("notes", NOTE_PREFIX)
            .eq("workCenterId", workCenterId)
            .gte("startTime", iso(oldest - 60_000))
        )
      )
    );
    part.forEach(([workCenterId], i) => recentByWorkCenter.set(workCenterId, results[i] ?? []));
  }

  const runInserts: Record<string, unknown>[] = [];
  const stillOpen = new Set<string>();
  for (const { run, start, end } of wanted) {
    const existing = (recentByWorkCenter.get(run.workCenterId) ?? []).find(
      (e) => e.jobOperationId === run.opId && Math.abs(Date.parse(e.startTime) - start) < 1000
    );
    if (!existing) {
      runInserts.push({
        jobOperationId: run.opId,
        workCenterId: run.workCenterId,
        type: "Machine",
        startTime: iso(start),
        endTime: end === null ? null : iso(end),
        notes: NOTE_PREFIX,
        companyId,
        createdBy: SYSTEM_USER
      });
      continue;
    }
    if (end === null) {
      stillOpen.add(existing.id);
    } else if (existing.endTime === null) {
      await must(
        "close productionEvent",
        table("productionEvent")
          .update({ endTime: iso(end), updatedBy: SYSTEM_USER, updatedAt: nowIso })
          .eq("id", existing.id)
      );
      stillOpen.add(existing.id); // handled
      bump("run records closed");
    }
  }
  for (const part of chunk(runInserts, 200)) {
    await must("insert productionEvent", table("productionEvent").insert(part));
  }
  if (runInserts.length) bump("run records added", runInserts.length);

  // Any other open record: end it at its machine's next stop, the next order
  // scan, or now.
  for (const event of openEvents) {
    if (stillOpen.has(event.id)) continue;
    const name = event.workCenterId ? nameByWorkCenter.get(event.workCenterId) : undefined;
    const stretches = name ? stretchesByMachine.get(name) : undefined;
    if (!stretches) continue;
    const start = Date.parse(event.startTime);
    const candidates = [now];
    for (const stretch of stretches) {
      if (stretch.end !== null && stretch.end > start) candidates.push(stretch.end);
    }
    const run = name ? currentRun.get(name) : undefined;
    if (run && run.opId !== event.jobOperationId && run.since > start) candidates.push(run.since);
    await must(
      "close productionEvent",
      table("productionEvent")
        .update({ endTime: iso(Math.min(...candidates)), updatedBy: SYSTEM_USER, updatedAt: nowIso })
        .eq("id", event.id)
    );
    bump("run records closed");
  }

  for (const op of await selectIn<{ id: string; machineTime: number | null; machineUnit: string | null }>(
    "jobOperation times",
    [...secondsPerPieceByOp.keys()],
    (part) => table("jobOperation").select("id, machineTime, machineUnit").in("id", part)
  )) {
    const seconds = secondsPerPieceByOp.get(op.id)!;
    if (op.machineUnit === "Seconds/Piece" && Math.abs(Number(op.machineTime ?? 0) - seconds) < 0.01) continue;
    await must(
      "update operation time",
      table("jobOperation")
        .update({ machineTime: seconds, machineUnit: "Seconds/Piece", updatedBy: SYSTEM_USER, updatedAt: nowIso })
        .eq("id", op.id)
    );
    bump("operation times updated");
  }

  // 6. Order switch = previous order done; switching back reopens it.
  type OpState = { id: string; jobId: string; workCenterId: string | null; status: string; description: string | null };
  const OP_COLUMNS = "id, jobId, workCenterId, status, description";
  const openOps = await must<OpState[]>(
    "open sync operations",
    table("jobOperation")
      .select(OP_COLUMNS)
      .eq("companyId", companyId)
      .eq("createdBy", SYSTEM_USER)
      .not("status", "in", "(Done,Canceled)")
  );
  const currentOpIds = [...currentIndexByWorkCenter.values()]
    .map((index) => opByIndex.get(index))
    .filter((id): id is string => !!id);
  const currentOps = new Map(
    (
      await selectIn<OpState>("current operations", currentOpIds, (part) =>
        table("jobOperation").select(OP_COLUMNS).in("id", part)
      )
    ).map((op) => [op.id, op])
  );
  const indexOf = (op: OpState) => clean((op.description ?? "").split(" · ").pop());

  const toReopen: { op: OpState; workCenterId: string }[] = [];
  for (const [workCenterId, index] of currentIndexByWorkCenter) {
    const opId = opByIndex.get(index);
    const op = opId ? currentOps.get(opId) : undefined;
    if (op && (op.status === "Done" || op.workCenterId !== workCenterId)) {
      toReopen.push({ op, workCenterId });
    }
  }
  for (const { op, workCenterId } of toReopen) {
    if (op.status === "Done") {
      await must(
        "reopen job",
        table("job")
          .update({ status: "In Progress", completedDate: null, updatedBy: SYSTEM_USER, updatedAt: nowIso })
          .eq("id", op.jobId)
          .eq("status", "Completed")
      );
      bump("operations reopened");
    }
    await must(
      "reopen operation",
      table("jobOperation")
        .update({ status: "In Progress", workCenterId, updatedBy: SYSTEM_USER, updatedAt: nowIso })
        .eq("id", op.id)
    );
    op.status = "In Progress";
    op.workCenterId = workCenterId;
  }

  const reopenedIds = new Set(toReopen.map(({ op }) => op.id));
  const toClose = openOps.filter((op) => {
    if (!op.workCenterId || reopenedIds.has(op.id)) return false;
    const current = currentIndexByWorkCenter.get(op.workCenterId);
    return !!current && current !== indexOf(op);
  });
  const closing = new Set(toClose.map((op) => op.id));
  // Every operation of the affected jobs (not just sync ones) decides "last".
  const opsByJob = new Map<string, OpState[]>();
  for (const op of await selectIn<OpState>(
    "job operations",
    toClose.map((op) => op.jobId),
    (part) => table("jobOperation").select(OP_COLUMNS).in("jobId", part)
  )) {
    const list = opsByJob.get(op.jobId) ?? [];
    list.push(reopenedIds.has(op.id) ? { ...op, status: "In Progress" } : op);
    opsByJob.set(op.jobId, list);
  }
  for (const op of toClose) {
    const siblings = opsByJob.get(op.jobId) ?? [];
    const jobFinished = siblings.every(
      (o) => o.status === "Done" || o.status === "Canceled" || closing.has(o.id)
    );
    if (jobFinished) {
      // Complete the job before its last operation so the finish interceptor
      // skips complete_job_to_inventory.
      await must(
        "complete job",
        table("job")
          .update({ status: "Completed", completedDate: nowIso, updatedBy: SYSTEM_USER, updatedAt: nowIso })
          .eq("id", op.jobId)
          .neq("status", "Completed")
      );
    }
    await must(
      "finish operation",
      table("jobOperation")
        .update({ status: "Done", updatedBy: SYSTEM_USER, updatedAt: nowIso })
        .eq("id", op.id)
    );
    for (const sibling of opsByJob.get(op.jobId) ?? []) {
      if (sibling.id === op.id) sibling.status = "Done";
    }
    closing.delete(op.id);
    bump("operations finished (order switched)");
    if (jobFinished) bump("jobs completed");
  }

  logger.info("production sync", { orders: orders.size, ...stats });
  return { orders: orders.size, ...stats, unassignedCount: unassigned.length, unassigned: unassigned.slice(0, 50) };
}

export const productionSyncFunction = inngest.createFunction(
  { id: "production-sync", retries: 1, concurrency: { limit: 1 } },
  { cron: "*/5 * * * *" },
  async ({ step, logger }) => {
    if (!MACHINE_METER_API_BASE_URL?.trim()) {
      return { skipped: "MACHINE_METER_API_BASE_URL is not set" };
    }
    return step.run("sync-machinemeter-production", () => syncProduction(logger));
  }
);
