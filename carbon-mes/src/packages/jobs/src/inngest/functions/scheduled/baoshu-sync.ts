/**
 * 报数 (closing-entry) → Carbon, once a day (08:30 Toronto, after the night
 * shift has reported) or on demand (event `carbon/baoshu.sync`).
 *
 * Reads the last three production dates of closing entries and their scrap
 * counts straight from 报数's Cloudflare D1 (REST API, read-only token;
 * nothing is written to D1), so late entries, corrections and deletions are
 * picked up. Each entry lands on the job operation for its order + machine:
 *  - Production row = 报数's good quantity; the meter row for that shift is
 *    dropped, and production-sync uses 报数's cavity for the meter count.
 *  - One Scrap row per 报数 category, reason "Quality" for now, the category
 *    in notes.
 * Rows are keyed `BS|entry|machine|date|shift[|category]` in notes, details
 * after " · ". Absurd quantities (typed meters with an extra digit) are held.
 */
import {
  BAOSHU_D1_ACCOUNT_ID,
  BAOSHU_D1_DATABASE_ID,
  BAOSHU_D1_TOKEN
} from "@carbon/env";
import { inngest } from "../../client";
import {
  BAOSHU_NOTE_PREFIX,
  CAP_STORAGE_UNIT,
  capItemId,
  carbonQueries,
  chunk,
  DEFAULT_SHIFT_CYCLE_LIMIT,
  first,
  parseIndex,
  SHIFT_CYCLE_LIMIT,
  SYSTEM_USER
} from "./production-sync";

// Production dates re-read each run: today and the two before.
const WINDOW_DAYS = 2;
// All 报数 scrap counts as a quality problem for now (Carbon's own reason).
const SCRAP_REASON = "Quality";
const D1_TIMEOUT_MS = 20_000;
// Cap 报数 is received into stock from this production date on; earlier
// output is not back-filled.
const CAP_STOCK_START = "2026-11-03";

// Same categories and labels as the closing-entry form (src/scrap-record.mjs).
// Drilling residue is left out, as it is from the form's own scrap total.
const SCRAP_FIELDS: [string, string][] = [
  ["scrap_tube_damaged", "撞壞"],
  ["scrap_scratch", "劃痕"],
  ["scrap_black_spot_rusty", "黑點＆銹漬"],
  ["scrap_change_order", "轉單走色"],
  ["scrap_pe_adjust", "PE 調機"],
  ["scrap_tube_variants", "管變形"],
  ["scrap_discolor", "色差"],
  ["scrap_crack", "氣紋＆裂紋"],
  ["scrap_over_mold", "溶膠＆殘膠"],
  ["scrap_pull_up", "拉高"],
  ["scrap_label_not_to_the_top", "Label 高低＆不到頂"],
  ["scrap_orange_peel", "橙皮紋"],
  ["scrap_blank", "白管"],
  ["scrap_label_content_skewed", "內容歪斜"],
  ["scrap_short_shot", "注不滿"],
  ["scrap_tube_wall_thickness_unevenness", "厚薄不均"],
  ["scrap_other", "其他"]
];

type Entry = {
  id: number;
  /** Production date (YYYY-MM-DD); shift 3 belongs to the previous day. */
  date: string;
  shift: string;
  /** Upper-case machine, e.g. `C34`, `CM23B`. */
  machine: string;
  /** Order number as reported, e.g. `40905S`. */
  index: string;
  qty: number;
  cavity: number | null;
  employee: string | null;
  mold: string | null;
  stopReason: string | null;
  scrap: { field: string; label: string; quantity: number }[];
  scrapOtherNote: string | null;
};
type D1Row = Record<string, string | number | null>;

function configured() {
  return Boolean(
    BAOSHU_D1_TOKEN?.trim() && BAOSHU_D1_ACCOUNT_ID?.trim() && BAOSHU_D1_DATABASE_ID?.trim()
  );
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out || null;
}

function moldOf(details: unknown): string | null {
  const raw = text(details);
  if (!raw) return null;
  try {
    return text((JSON.parse(raw) as { mold?: unknown }).mold);
  } catch {
    return null;
  }
}

/**
 * Active entries for production dates `from`..`to`. The same shift is
 * sometimes submitted twice by different people (same machine, order, meters
 * and quantity); only the newest copy is kept.
 */
async function readEntries(from: string, to: string): Promise<Entry[]> {
  const scrapColumns = SCRAP_FIELDS.map(([field]) => `r.${field}`).join(", ");
  // Status is filtered below, not in SQL: `e.status = 'active'` makes D1 walk
  // the status index over every entry ever (~35k rows read instead of ~2k).
  const sql = `SELECT e.id, e.status, s.production_date AS date, e.shift, e.machine_id AS machine,
      e.index_no AS idx, e.qty, e.cavity, e.start_meter, e.end_meter,
      COALESCE(e.employee_id, s.employee_id) AS employee, e.production_details,
      e.machine_stop_reason, ${scrapColumns}, r.scrap_other_note
    FROM closing_submissions s
    JOIN closing_entries e ON e.submission_id = s.id
    LEFT JOIN scrap_records r ON r.entry_id = e.id
    WHERE s.production_date >= ?1 AND s.production_date <= ?2`;

  const url = `https://api.cloudflare.com/client/v4/accounts/${BAOSHU_D1_ACCOUNT_ID!.trim()}/d1/database/${BAOSHU_D1_DATABASE_ID!.trim()}/query`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${BAOSHU_D1_TOKEN!.trim()}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ sql, params: [from, to] }),
    signal: AbortSignal.timeout(D1_TIMEOUT_MS)
  });
  const body = (await response.json().catch(() => null)) as {
    success?: boolean;
    errors?: { message?: string }[];
    result?: { results?: D1Row[] }[];
  } | null;
  if (!response.ok || !body?.success) {
    const reason = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
    throw new Error(`报数 D1: ${reason}`);
  }

  const newest = new Map<string, Entry>();
  for (const row of body.result?.[0]?.results ?? []) {
    if (row.status !== "active") continue;
    const machine = text(row.machine)?.toUpperCase();
    const index = text(row.idx);
    const date = text(row.date);
    const shift = text(row.shift);
    const qty = Number(row.qty);
    if (!machine || !index || !date || !shift || !Number.isFinite(qty) || qty <= 0) continue;

    const scrap: Entry["scrap"] = [];
    for (const [field, label] of SCRAP_FIELDS) {
      const quantity = Number(row[field] ?? 0);
      if (Number.isSafeInteger(quantity) && quantity > 0) scrap.push({ field, label, quantity });
    }
    const cavity = Number(row.cavity);
    const entry: Entry = {
      id: Number(row.id),
      date,
      shift,
      machine,
      index,
      qty,
      cavity: Number.isSafeInteger(cavity) && cavity > 0 ? cavity : null,
      employee: text(row.employee),
      mold: moldOf(row.production_details),
      stopReason: text(row.machine_stop_reason),
      scrap,
      scrapOtherNote: text(row.scrap_other_note)
    };
    const key = [date, shift, machine, index.toUpperCase(), row.start_meter, row.end_meter, qty].join("|");
    const current = newest.get(key);
    if (!current || entry.id > current.id) newest.set(key, entry);
  }
  return [...newest.values()];
}

async function syncBaoshu(logger: { info: (...args: unknown[]) => void }) {
  const { table, must, selectIn, selectAll } = carbonQueries();
  const stats: Record<string, number> = {};
  const bump = (key: string, by = 1) => {
    stats[key] = (stats[key] ?? 0) + by;
  };
  const held: { entry: string; reason: string }[] = [];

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
  const localDate = (offsetDays: number) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: location.timezone || "America/Toronto" }).format(
      new Date(Date.now() - offsetDays * 24 * 60 * 60 * 1000)
    );
  const dates = Array.from({ length: WINDOW_DAYS + 1 }, (_, i) => localDate(WINDOW_DAYS - i));

  const entries = await readEntries(dates[0]!, dates.at(-1)!);
  bump("entries", entries.length);

  const workCenters = new Map(
    (
      await must<{ id: string; name: string }[]>(
        "workCenter",
        table("workCenter").select("id, name").eq("companyId", companyId).eq("active", true)
      )
    ).map((wc) => [wc.name.toUpperCase(), wc.id])
  );
  const indexes = [...new Set(entries.flatMap((e) => [e.index, e.index.toUpperCase()]))];
  const jobs = await selectIn<{ id: string; jobId: string }>("job", indexes, (part) =>
    table("job").select("id, jobId").eq("companyId", companyId).in("jobId", part)
  );
  const jobByIndex = new Map(jobs.map((j) => [j.jobId.toUpperCase(), j.id]));
  const orderByJob = new Map(jobs.map((j) => [j.id, j.jobId]));
  type Op = { id: string; workCenterId: string | null; segment: string | null };
  const opsByJob = new Map<string, Op[]>();
  for (const op of await selectIn<{ id: string; jobId: string; description: string | null; workCenterId: string | null; status: string }>(
    "jobOperation",
    [...jobByIndex.values()],
    (part) => table("jobOperation").select("id, jobId, description, workCenterId, status").in("jobId", part)
  )) {
    if (op.status === "Canceled") continue;
    const list = opsByJob.get(op.jobId) ?? [];
    list.push({
      id: op.id,
      workCenterId: op.workCenterId,
      segment: parseIndex((op.description ?? "").split(" · ").pop())?.segment ?? null
    });
    opsByJob.set(op.jobId, list);
  }

  let scrapReasonId = (
    await must<{ id: string }[]>(
      "scrapReason",
      table("scrapReason").select("id").eq("companyId", companyId).eq("name", SCRAP_REASON).limit(1)
    )
  )[0]?.id;
  if (!scrapReasonId && entries.some((e) => e.scrap.length)) {
    scrapReasonId = first(
      await must<{ id: string }[]>(
        "insert scrapReason",
        table("scrapReason").insert({ name: SCRAP_REASON, companyId, createdBy: SYSTEM_USER }).select("id")
      ),
      "insert scrapReason"
    ).id;
  }

  type Row = {
    jobOperationId: string;
    type: "Production" | "Scrap";
    quantity: number;
    scrapReasonId: string | null;
    notes: string;
  };
  const wanted = new Map<string, Row>();
  // Cap stock movements per 报数 entry key: cap output is received, and the
  // good tubes of the operation that puts the cap on consume one cap each.
  type CapMove = { jobId: string; order: string; date: string; qty: number; type: "Output" | "Consumption" };
  const capWanted = new Map<string, CapMove>();
  for (const entry of entries) {
    const segment = /^[A-Z]+/.exec(entry.machine)?.[0] ?? "";
    const where = `${entry.machine} ${entry.date} 班${entry.shift} ${entry.index}`;
    // The meter's per-shift ceiling, in pieces (C26 once came to 50 million).
    const limit = (SHIFT_CYCLE_LIMIT[segment] ?? DEFAULT_SHIFT_CYCLE_LIMIT) * (entry.cavity ?? 1);
    if (entry.qty > limit) {
      held.push({ entry: where, reason: `良品数 ${entry.qty} > ${limit}` });
      bump("held (abnormal)");
      continue;
    }
    const jobId = jobByIndex.get(entry.index.toUpperCase());
    if (!jobId) {
      // Orders never scanned on a MachineMeter board (M22, SH, manual …).
      bump("skipped (order not in Carbon)");
      continue;
    }
    const ops = opsByJob.get(jobId) ?? [];
    const wcId = workCenters.get(entry.machine);
    const op = (wcId && ops.find((o) => o.workCenterId === wcId)) || ops.find((o) => o.segment === segment);
    if (!op) {
      held.push({ entry: where, reason: "工单里没有这台机器的工序" });
      bump("skipped (no operation)");
      continue;
    }
    const key = [BAOSHU_NOTE_PREFIX, entry.id, entry.machine, entry.date, entry.shift].join("|");
    const details = [
      entry.cavity && `穴数 ${entry.cavity}`,
      entry.employee && `工号 ${entry.employee}`,
      entry.mold && `模具 ${entry.mold}`,
      entry.stopReason && `停机 ${entry.stopReason.slice(0, 200)}`
    ].filter(Boolean);
    wanted.set(key, {
      jobOperationId: op.id,
      type: "Production",
      quantity: entry.qty,
      scrapReasonId: null,
      notes: [key, ...details].join(" · ")
    });
    if (entry.date >= CAP_STOCK_START) {
      const move = { jobId, order: orderByJob.get(jobId)!, date: entry.date, qty: entry.qty };
      // Caps go on at assembly (CM); orders without CM cap on the tube line.
      const capsOn = ops.some((o) => o.segment === "CM") ? "CM" : "T";
      if (op.segment === "C") capWanted.set(key, { ...move, type: "Output" });
      else if (op.segment === capsOn) capWanted.set(key, { ...move, type: "Consumption" });
    }
    for (const scrap of entry.scrap) {
      const scrapKey = `${key}|${scrap.field}`;
      const note = scrap.field === "scrap_other" ? entry.scrapOtherNote?.slice(0, 200) : null;
      wanted.set(scrapKey, {
        jobOperationId: op.id,
        type: "Scrap",
        quantity: scrap.quantity,
        scrapReasonId: scrapReasonId ?? null,
        notes: [scrapKey, scrap.label, note].filter(Boolean).join(" · ")
      });
    }
  }

  // Rows already written for these dates; whatever is no longer wanted
  // (deleted or held in 报数, moved elsewhere) is removed.
  const existing = new Map<string, Row & { id: string }>();
  for (const date of dates) {
    for (const row of await selectAll<Row & { id: string }>("existing rows", () =>
      table("productionQuantity")
        .select("id, jobOperationId, type, quantity, scrapReasonId, notes")
        .eq("companyId", companyId)
        .like("notes", `${BAOSHU_NOTE_PREFIX}|%|${date}|%`)
        .order("id")
    )) {
      existing.set(row.notes.split(" · ")[0]!, row);
    }
  }

  const toInsert: Record<string, unknown>[] = [];
  const toDelete: string[] = [];
  const now = new Date().toISOString();
  for (const [key, row] of wanted) {
    const current = existing.get(key);
    existing.delete(key);
    if (!current || current.jobOperationId !== row.jobOperationId) {
      // Moving a row to another operation = remove + add, so both
      // operations' quantities are recalculated.
      if (current) toDelete.push(current.id);
      toInsert.push({ ...row, companyId, createdBy: SYSTEM_USER });
      continue;
    }
    if (
      Number(current.quantity) !== row.quantity ||
      current.notes !== row.notes ||
      current.scrapReasonId !== row.scrapReasonId
    ) {
      await must(
        "update row",
        table("productionQuantity")
          .update({
            quantity: row.quantity,
            notes: row.notes,
            scrapReasonId: row.scrapReasonId,
            updatedBy: SYSTEM_USER,
            updatedAt: now
          })
          .eq("id", current.id)
      );
      bump("rows updated");
    }
  }
  toDelete.push(...[...existing.values()].map((row) => row.id));
  for (const part of chunk(toDelete)) {
    await must("delete rows", table("productionQuantity").delete().in("id", part));
  }
  for (const part of chunk(toInsert, 200)) {
    await must("insert rows", table("productionQuantity").insert(part));
  }
  if (toDelete.length) bump("rows removed", toDelete.length);
  if (toInsert.length) bump("rows inserted", toInsert.length);

  // A reported shift replaces the meter's count. production-sync does this for
  // orders still running; finished orders it no longer visits are done here.
  const reported = new Set<string>();
  for (const [key, row] of wanted) {
    if (row.type !== "Production") continue;
    const [, , machine, date, shift] = key.split("|");
    reported.add(`${row.jobOperationId}|${machine}|${date}|${shift}`);
  }
  const meterRows: string[] = [];
  const reportedOps = [...new Set([...wanted.values()].map((row) => row.jobOperationId))];
  for (const part of chunk(reportedOps, 10)) {
    for (const row of await selectAll<{ id: string; jobOperationId: string; notes: string }>("meter rows", () =>
      table("productionQuantity")
        .select("id, jobOperationId, notes")
        .eq("type", "Production")
        .like("notes", "MM|%")
        .in("jobOperationId", part)
        .order("id")
    )) {
      const [, machine, date, shift] = row.notes.split(" · ")[0]!.split("|");
      if (reported.has(`${row.jobOperationId}|${machine?.toUpperCase()}|${date}|${shift}`)) {
        meterRows.push(row.id);
      }
    }
  }
  for (const part of chunk(meterRows)) {
    await must("delete meter rows", table("productionQuantity").delete().in("id", part));
  }
  if (meterRows.length) bump("meter rows replaced", meterRows.length);

  // Cap stock: each reported cap shift is received into 盖子仓 as the order's
  // cap item, and each reported CM (else T) shift consumes as many caps.
  // Ledger rows carry the entry key in `comment`; reruns post only the
  // difference, so corrections and deletions in 报数 come through too.
  const capDates = dates.filter((date) => date >= CAP_STOCK_START);
  if (capDates.length) {
    const capItems = new Map(
      (
        await selectIn<{ id: string; readableId: string }>(
          "cap item",
          [...new Set([...capWanted.values()].map((c) => capItemId(c.order)))],
          (part) => table("item").select("id, readableId").eq("companyId", companyId).in("readableId", part)
        )
      ).map((i) => [i.readableId, i.id])
    );
    const storageUnitId =
      (
        await must<{ id: string }[]>(
          "cap storageUnit",
          table("storageUnit")
            .select("id")
            .eq("companyId", companyId)
            .eq("locationId", location.id)
            .eq("name", CAP_STORAGE_UNIT)
            .limit(1)
        )
      )[0]?.id ?? null;

    type Posted = { quantity: number; itemId: string; jobId: string | null; date: string; type: CapMove["type"] };
    const posted = new Map<string, Posted>();
    for (const date of capDates) {
      for (const row of await selectAll<{
        comment: string;
        quantity: number;
        itemId: string;
        documentId: string | null;
        entryType: CapMove["type"];
      }>("cap ledger", () =>
        table("itemLedger")
          .select("comment, quantity, itemId, documentId, entryType")
          .eq("companyId", companyId)
          .in("entryType", ["Output", "Consumption"])
          .like("comment", `${BAOSHU_NOTE_PREFIX}|%|${date}|%`)
          .order("id")
      )) {
        const current = posted.get(row.comment);
        posted.set(row.comment, {
          quantity: (current?.quantity ?? 0) + Number(row.quantity),
          itemId: row.itemId,
          jobId: row.documentId,
          date,
          type: row.entryType
        });
      }
    }

    const ledger: Record<string, unknown>[] = [];
    const post = (
      key: string,
      type: CapMove["type"],
      itemId: string,
      jobId: string | null,
      date: string,
      quantity: number
    ) => {
      if (quantity === 0) return;
      ledger.push({
        postingDate: date,
        entryType: type,
        documentType: type === "Output" ? "Job Receipt" : "Job Consumption",
        documentId: jobId,
        itemId,
        locationId: location.id,
        storageUnitId,
        quantity,
        comment: key,
        companyId,
        createdBy: SYSTEM_USER
      });
    };
    for (const [key, cap] of capWanted) {
      const itemId = capItems.get(capItemId(cap.order));
      if (!itemId) {
        bump("cap skipped (no cap item yet)");
        continue;
      }
      const signed = cap.type === "Output" ? cap.qty : -cap.qty;
      const current = posted.get(key);
      posted.delete(key);
      if (current && (current.itemId !== itemId || current.type !== cap.type)) {
        post(key, current.type, current.itemId, current.jobId, cap.date, -current.quantity);
        post(key, cap.type, itemId, cap.jobId, cap.date, signed);
      } else {
        post(key, cap.type, itemId, cap.jobId, cap.date, signed - (current?.quantity ?? 0));
      }
    }
    // Entries deleted or held in 报数 since they were posted.
    for (const [key, current] of posted) {
      post(key, current.type, current.itemId, current.jobId, current.date, -current.quantity);
    }
    for (const part of chunk(ledger, 200)) {
      await must("insert cap ledger", table("itemLedger").insert(part));
    }
    if (ledger.length) bump("cap stock postings", ledger.length);
  }

  logger.info("baoshu sync", { dates, ...stats });
  return { dates, ...stats, heldCount: held.length, held: held.slice(0, 50) };
}

export const baoshuSyncFunction = inngest.createFunction(
  { id: "baoshu-sync", retries: 2, concurrency: { limit: 1 } },
  [{ cron: "TZ=America/Toronto 30 8 * * *" }, { event: "carbon/baoshu.sync" }],
  async ({ step, logger }) => {
    if (!configured()) return { skipped: "BAOSHU_D1_* is not set" };
    return step.run("sync-baoshu", () => syncBaoshu(logger));
  }
);
