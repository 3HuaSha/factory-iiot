/**
 * View model for the phone PWA machine overview (`/shop`) and machine detail
 * (`/shop/:workCenterId`).
 *
 * Machine = work center. Status is derived from open production events and
 * open maintenance dispatches — there is no `machine.status` column.
 */

/**
 * Display statuses on `/shop` tiles + detail.
 *
 * MachineMeter decides whether the machine is running; open dispatches only
 * explain why it is stopped. A running machine with an open problem stays
 * `running` and the tile shows a 有问题 badge.
 *
 * - `down` = 故障停机: not running with an open fault / issue dispatch.
 * - `plannedDown` = 计划停机 / 换模: not running with an open planned dispatch.
 * - `unreported` = 停机未报: not running for UNREPORTED_STOP_MINUTES with a
 *   work order and no open dispatch.
 * - `standby` (待机) / `idle` (空闲): not running, by whether Meter reports a
 *   work order.
 * - `awaitingStart` = 待开机 after Complete when not running.
 * - `offline` = Meter power-off / unreachable pulse (code 4).
 */
export const shopMachineStatuses = [
  "running",
  "idle",
  "standby",
  "break",
  "down",
  "plannedDown",
  "unreported",
  "awaitingStart",
  "offline"
] as const;

export type ShopMachineStatus = (typeof shopMachineStatuses)[number];

/**
 * Grid filter chips: Running + Down only (idle/break still show on tiles when
 * no chip is selected — filter state `"all"`).
 */
export const shopStatusFilterChips = ["running", "down"] as const;

export type ShopStatusFilterChip = (typeof shopStatusFilterChips)[number];

export type ShopStatusFilter = "all" | ShopStatusFilterChip;

export const shopStatusFilters = ["all", ...shopStatusFilterChips] as const;

/**
 * Availability / repair episode kind stored in `maintenanceDispatch.content.shopKind`.
 * `issue` = non-blocking 「报问题」 (machine stays running/idle/break).
 */
export const shopDispatchKinds = [
  "break",
  "planned",
  "fault",
  "issue"
] as const;

export type ShopDispatchKind = (typeof shopDispatchKinds)[number];

export type ShopOpenDispatch = {
  id: string;
  maintenanceDispatchId: string | null;
  status: string | null;
  assignee: string | null;
  assigneeName: string | null;
  oeeImpact: string | null;
  priority: string | null;
  workCenterId: string | null;
  /** True when the signed-in user has an open maintenanceDispatchEvent. */
  isWorking: boolean;
  /** Derived from `content.shopKind` / `oeeImpact`. */
  shopKind: ShopDispatchKind;
  /** Plain note from `content.note` (mobile MVP). */
  note: string | null;
  /** `content.plannedType` on planned dispatches: `mold` = 换模, else 计划停机. */
  plannedType?: string | null;
  /** When the dispatch was created (ISO), if loaded. */
  createdAt: string | null;
};

/**
 * MIS (`getMIS`) facts for the order the machine is scanned on — materials,
 * molds and quantities shown on `/shop/:workCenterId`.
 */
export type ShopOrderInfo = {
  /** MIS release number, e.g. `40020-1` (index without `#segment`). */
  order: string;
  /** MachineMeter segment of the current index: T / C / CM / SH … */
  segment: string | null;
  /** 管径×管长 + 管色, e.g. `D35×135 WHITE`. */
  product: string | null;
  label: string | null;
  tubeMaterial: string | null;
  tubeColor: string | null;
  tubeMold: string | null;
  capMold: string | null;
  capMaterial: string | null;
  capColor: string | null;
  orifice: string | null;
  orderQuantity: number | null;
  /** MIS 入库 for the order (finished tubes). */
  warehouseQuantity: number | null;
  /**
   * Cap segment only, from Carbon's stock of the order's cap item: caps
   * received from 报数 so far, and what is still in stock after picking.
   */
  capReceived: number | null;
  capOnHand: number | null;
};

/**
 * Today's run time for one machine from Carbon's own run records
 * (`productionEvent`, written from MachineMeter's status log). Availability =
 * running ÷ elapsed, the same basis as ERP's Work Center Utilization.
 */
export type ShopMachineToday = {
  /** Local midnight (ISO) the day starts at. */
  dayStart: string;
  elapsedMinutes: number;
  runningMinutes: number;
  /** 0–1. */
  availability: number;
  /** 96 × 15-minute slots from midnight: mostly running? null = future. */
  slots: (boolean | null)[];
};

/** Linked job + inspection for the open production event on a machine. */
export type ShopCurrentWork = {
  jobReadableId: string | null;
  /** Internal job row id — for ERP deep links when present. */
  jobId: string | null;
  jobOperationId: string | null;
  operationStatus: string | null;
  operationType: string | null;
  inspectionId: string | null;
  inspectionStatus: string | null;
};

export type ShopMachine = {
  id: string;
  name: string;
  /** Description, or first process id when description is empty. */
  subtitle: string | null;
  departmentName: string | null;
  status: ShopMachineStatus;
  currentJobReadableId: string | null;
  currentWork: ShopCurrentWork | null;
  isBlocked: boolean;
  openDispatches: ShopOpenDispatch[];
  /**
   * True when downtime just ended (停机 → 空闲). Cleared when someone opens
   * `/shop/:workCenterId`. Server-backed (Redis) so every shop device sees it.
   */
  justFixed?: boolean;
  /**
   * Actual current WO from MachineMeter (`Index_`), when the API is configured
   * and returned a value. Prefer this on the grid over Carbon productionEvent.
   */
  meterWorkOrder?: string | null;
  /**
   * Meter says the job QR was not scanned: `meterWorkOrder` is null, the tile
   * shows 未扫码 instead of a 单号, and the machine does not count as having a WO.
   */
  meterQrMissing?: boolean;
  /** Status from Carbon signals alone, before the Meter merge. */
  carbonStatus?: ShopMachineStatus;
  /** Meter physical status used for the merge, when available. */
  meterPhysical?: "running" | "idle" | "stopped" | "offline" | "unknown" | null;
  /** ISO time the machine stopped running per the Meter status log, if not running. */
  meterNotRunningSince?: string | null;
  /** Whole minutes since `meterNotRunningSince`, computed on the server at load time. */
  meterNotRunningMinutes?: number | null;
  /** Whole minutes since the board's last heartbeat; ≥ NO_SIGNAL_MINUTES shows 失联. */
  meterLastSeenMinutes?: number | null;
  /**
   * Board heartbeats but has sent no machine data for NO_MACHINE_DATA_MINUTES:
   * the machine is not answering (powered off), so the tile shows 停机.
   */
  meterMachineSilent?: boolean;
};

/**
 * Reminder kinds, all appended by explicit actions: `down` = 报修 (fault
 * reported), `recovered` = 已修好 (repair completed), `issue` = 报问题.
 * `awaitingStart` is no longer written; kept so older stored rows still parse.
 */
export const shopAlertKinds = [
  "down",
  "recovered",
  "issue",
  "awaitingStart"
] as const;

export type ShopAlertKind = (typeof shopAlertKinds)[number];

/** One row on the `/shop/alerts` 提醒 page. */
export type ShopAlert = {
  id: string;
  kind: ShopAlertKind;
  workCenterId: string;
  workCenterName: string;
  /** ISO timestamp when the transition was detected / issue was reported. */
  createdAt: string;
  /** Optional problem note (set for `issue` alerts). */
  note?: string | null;
};

/**
 * Assign picker columns on machine detail (fault / planned). Matched via
 * `employeeType.name` aliases in `SHOP_ASSIGN_GROUP_ALIASES`.
 * Display order: 主管 → PE → 模房 → 维修.
 */
export const shopAssignGroups = ["supervisor", "pe", "mold", "repair"] as const;

export type ShopAssignGroup = (typeof shopAssignGroups)[number];

/** Employee row for the `/shop` assign-person picker. */
export type ShopPerson = {
  id: string;
  name: string;
  avatarUrl: string | null;
  locationId: string | null;
  employeeTypeName: string | null;
  /** Which assign group this person falls into, if any. */
  assignGroup: ShopAssignGroup | null;
};

export type ShopOverview = {
  locationId: string;
  locationName: string | null;
  userId: string;
  machines: ShopMachine[];
  /** Active employees in the company (location peers sorted first in the UI). */
  people: ShopPerson[];
  /**
   * Meter physical status by workCenterId when MachineMeter was reachable.
   * Used by alert sync for 待开机 auto-clear; null entries when Meter unset.
   */
  meterPhysicalByWorkCenterId?: Record<
    string,
    "running" | "idle" | "stopped" | "offline" | "unknown" | null
  >;
  meterAvailable?: boolean;
};

/** Comment row shown on the machine detail page. */
export type ShopDispatchComment = {
  id: string;
  comment: string;
  createdAt: string | null;
  createdByName: string | null;
};

/** Storage object listed under `${companyId}/maintenance/${dispatchId}/`. */
export type ShopDispatchFile = {
  name: string;
  /** Preview path for `/file/preview/private/...`. */
  path: string;
};

/** Completed/cancelled history stub for Phase 1. */
export type ShopDispatchHistoryItem = {
  id: string;
  maintenanceDispatchId: string | null;
  status: string | null;
  shopKind: ShopDispatchKind;
  assigneeName: string | null;
  completedAt: string | null;
  note: string | null;
};

export type ShopMachineDetail = {
  machine: ShopMachine;
  people: ShopPerson[];
  userId: string;
  locationId: string;
  locationName: string | null;
  /** Comments keyed by open dispatch id. */
  commentsByDispatchId: Record<string, ShopDispatchComment[]>;
  /** Files keyed by open dispatch id. */
  filesByDispatchId: Record<string, ShopDispatchFile[]>;
  /** Recent closed dispatches (minimal Phase 1 list). */
  history: ShopDispatchHistoryItem[];
  meterPhysicalByWorkCenterId?: Record<
    string,
    "running" | "idle" | "stopped" | "offline" | "unknown" | null
  >;
  meterAvailable?: boolean;
};

/** Mutations from the `/shop` detail page. */
export const shopMaintenanceActions = [
  "ReportBreak",
  "ReportPlanned",
  "ReportDowntime",
  /** Non-blocking problem report — does not take the machine offline. */
  "ReportIssue",
  "ResumeAvailability",
  "Assign",
  "Start",
  "End",
  "Complete",
  /** Clear Redis 待开机 after operator confirms the machine is running. */
  "ConfirmStarted"
] as const;

export type ShopMaintenanceAction = (typeof shopMaintenanceActions)[number];

/**
 * Crew boards under `/shop/repair` and `/shop/mold`. People are selected by
 * matching `employeeType.name` against configurable aliases (see
 * `SHOP_CREW_TYPE_ALIASES` in shop.utils).
 */
export const shopCrewKinds = ["repair", "mold"] as const;

export type ShopCrewKind = (typeof shopCrewKinds)[number];

/** One open dispatch assigned to a crew member (not Completed/Cancelled). */
export type ShopCrewTask = {
  id: string;
  maintenanceDispatchId: string | null;
  status: string | null;
  shopKind: ShopDispatchKind;
  note: string | null;
  workCenterId: string | null;
  workCenterName: string | null;
  createdAt: string | null;
};

/** Employee on a crew board + their open assigned tasks. */
export type ShopCrewMember = {
  id: string;
  name: string;
  avatarUrl: string | null;
  locationId: string | null;
  employeeTypeName: string | null;
  tasks: ShopCrewTask[];
};

export type ShopCrewBoard = {
  crew: ShopCrewKind;
  locationId: string;
  locationName: string | null;
  /** Matched `employeeType.name` values used for this board. */
  matchedTypeNames: string[];
  members: ShopCrewMember[];
};
