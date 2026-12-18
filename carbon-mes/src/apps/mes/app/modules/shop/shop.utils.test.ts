import { describe, expect, it } from "vitest";
import type { ShopMachine, ShopPerson } from "./shop.types";
import {
  countShopStatuses,
  defaultSelectedAssignIds,
  deriveShopMachineStatus,
  filterShopMachines,
  formatShopAge,
  formatShopTilePersonLine,
  groupPeopleByAssignGroup,
  groupShopMachinesByArea,
  hasOpenProblem,
  isMeterMachineSilent,
  isMeterSignalLost,
  isShopMachinePhysicallyRunning,
  isShopMachineSilentStop,
  mapMeterStatusCode,
  matchesShopAssignGroup,
  matchesShopCrewEmployeeType,
  mergeShopMachineStatus,
  meterNotRunningSince,
  minutesSince,
  normalizeMeterMachineId,
  normalizeMeterWorkOrder,
  parseShopDispatchContent,
  presentShopDispatchProblem,
  resolvePrimaryAssigneeId,
  resolveShopAssignGroup,
  resolveShopDispatchKind,
  shopAlertText,
  shopMachineSubtitle,
  shopStatusFromMeterPhysical
} from "./shop.utils";

describe("shopAlertText", () => {
  it("uses the note for 报修 and falls back when blank", () => {
    expect(
      shopAlertText({ kind: "down", workCenterName: "A01", note: " 漏油 " })
    ).toEqual({ title: "A01 报修", detail: "漏油" });
    expect(
      shopAlertText({ kind: "down", workCenterName: "A01", note: "  " })
    ).toEqual({ title: "A01 报修", detail: "故障报修，机台停机" });
  });

  it("describes 已修好", () => {
    expect(
      shopAlertText({ kind: "recovered", workCenterName: "A01", note: null })
    ).toEqual({ title: "A01 已修好", detail: "维修已完成" });
  });
});

describe("formatShopTilePersonLine", () => {
  it("joins assignee and downtime reason on one line when down", () => {
    expect(
      formatShopTilePersonLine({
        status: "down",
        assigneeName: "明 小",
        downtimeReason: "2号披风液压泄漏"
      })
    ).toEqual({ text: "明 小 · 2号披风液压泄漏", tone: "assignee" });
  });

  it("uses 未分配 then reason when down and unassigned", () => {
    expect(
      formatShopTilePersonLine({
        status: "down",
        assigneeName: null,
        downtimeReason: "异响"
      })
    ).toEqual({ text: "未分配 · 异响", tone: "unassigned" });
  });

  it("omits reason clutter when not down", () => {
    expect(
      formatShopTilePersonLine({
        status: "running",
        assigneeName: "明 小",
        downtimeReason: "should-not-show"
      })
    ).toEqual({ text: "明 小", tone: "assignee" });
    expect(
      formatShopTilePersonLine({
        status: "idle",
        assigneeName: null,
        downtimeReason: "should-not-show"
      })
    ).toEqual({ text: "—", tone: "empty" });
  });

  it("shows 待开机 placeholder when awaiting start and unassigned", () => {
    expect(
      formatShopTilePersonLine({
        status: "awaitingStart",
        assigneeName: null,
        downtimeReason: null
      })
    ).toEqual({ text: "待开机", tone: "empty" });
  });
});

describe("matchesShopCrewEmployeeType", () => {
  it("matches Chinese and English repair aliases", () => {
    expect(matchesShopCrewEmployeeType("机修", "repair")).toBe(true);
    expect(matchesShopCrewEmployeeType("维修班", "repair")).toBe(true);
    expect(matchesShopCrewEmployeeType("Maintenance", "repair")).toBe(true);
    expect(matchesShopCrewEmployeeType("Admin", "repair")).toBe(false);
  });

  it("matches mold-room aliases without colliding with repair", () => {
    expect(matchesShopCrewEmployeeType("模房", "mold")).toBe(true);
    expect(matchesShopCrewEmployeeType("Mold Shop", "mold")).toBe(true);
    expect(matchesShopCrewEmployeeType("机修", "mold")).toBe(false);
    expect(matchesShopCrewEmployeeType(null, "mold")).toBe(false);
  });
});

describe("matchesShopAssignGroup / resolveShopAssignGroup", () => {
  it("matches supervisor aliases", () => {
    expect(matchesShopAssignGroup("主管", "supervisor")).toBe(true);
    expect(matchesShopAssignGroup("班长", "supervisor")).toBe(true);
    expect(matchesShopAssignGroup("Supervisor", "supervisor")).toBe(true);
    expect(matchesShopAssignGroup("Manager", "supervisor")).toBe(true);
    expect(matchesShopAssignGroup("机修", "supervisor")).toBe(false);
  });

  it("matches PE aliases without colliding with other columns", () => {
    expect(matchesShopAssignGroup("PE", "pe")).toBe(true);
    expect(matchesShopAssignGroup("Pe", "pe")).toBe(true);
    expect(matchesShopAssignGroup("工艺", "pe")).toBe(true);
    expect(matchesShopAssignGroup("Process Engineer", "pe")).toBe(true);
    expect(matchesShopAssignGroup("工艺工程师", "pe")).toBe(true);
    expect(matchesShopAssignGroup("主管", "pe")).toBe(false);
    expect(matchesShopAssignGroup("机修", "pe")).toBe(false);
  });

  it("resolves groups in display order 主管 → PE → 模房 → 维修", () => {
    expect(resolveShopAssignGroup("主管")).toBe("supervisor");
    expect(resolveShopAssignGroup("PE")).toBe("pe");
    expect(resolveShopAssignGroup("工艺员")).toBe("pe");
    expect(resolveShopAssignGroup("模房")).toBe("mold");
    expect(resolveShopAssignGroup("维修班")).toBe("repair");
    expect(resolveShopAssignGroup("Admin")).toBe(null);
  });
});

describe("groupPeopleByAssignGroup / primary assignee", () => {
  const person = (
    overrides: Partial<ShopPerson> & Pick<ShopPerson, "id" | "name">
  ): ShopPerson => ({
    avatarUrl: null,
    locationId: null,
    employeeTypeName: null,
    assignGroup: null,
    ...overrides
  });

  it("buckets people and keeps empty columns", () => {
    const people = [
      person({ id: "1", name: "A", assignGroup: "supervisor" }),
      person({ id: "2", name: "B", assignGroup: "repair" }),
      person({ id: "3", name: "C", assignGroup: "pe" }),
      person({ id: "4", name: "D", assignGroup: null })
    ];
    const groups = groupPeopleByAssignGroup(people);
    expect(groups.supervisor.map((p) => p.id)).toEqual(["1"]);
    expect(groups.pe.map((p) => p.id)).toEqual(["3"]);
    expect(groups.mold).toEqual([]);
    expect(groups.repair.map((p) => p.id)).toEqual(["2"]);
  });

  it("defaults selection to every supervisor", () => {
    const people = [
      person({ id: "s1", name: "S1", assignGroup: "supervisor" }),
      person({ id: "s2", name: "S2", assignGroup: "supervisor" }),
      person({ id: "p1", name: "P1", assignGroup: "pe" })
    ];
    expect(defaultSelectedAssignIds(people)).toEqual(["s1", "s2"]);
  });

  it("picks primary = first selected 主管, else first overall column order", () => {
    const people = [
      person({ id: "s1", name: "S1", assignGroup: "supervisor" }),
      person({ id: "s2", name: "S2", assignGroup: "supervisor" }),
      person({ id: "p1", name: "P1", assignGroup: "pe" }),
      person({ id: "r1", name: "R1", assignGroup: "repair" })
    ];
    expect(resolvePrimaryAssigneeId(["p1", "s2", "r1"], people)).toBe("s2");
    expect(resolvePrimaryAssigneeId(["r1", "p1"], people)).toBe("p1");
    expect(resolvePrimaryAssigneeId([], people)).toBe(null);
  });
});

const machine = (
  overrides: Partial<ShopMachine> & Pick<ShopMachine, "id" | "name" | "status">
): ShopMachine => ({
  subtitle: null,
  departmentName: null,
  currentJobReadableId: null,
  currentWork: null,
  isBlocked: false,
  openDispatches: [],
  ...overrides
});

describe("resolveShopDispatchKind", () => {
  it("prefers explicit shopKind", () => {
    expect(
      resolveShopDispatchKind({ shopKind: "break", oeeImpact: "Down" })
    ).toBe("break");
  });

  it("keeps non-blocking issue even when oeeImpact is No Impact", () => {
    expect(
      resolveShopDispatchKind({ shopKind: "issue", oeeImpact: "No Impact" })
    ).toBe("issue");
  });

  it("infers planned / fault from oeeImpact", () => {
    expect(resolveShopDispatchKind({ oeeImpact: "Planned" })).toBe("planned");
    expect(resolveShopDispatchKind({ oeeImpact: "Down" })).toBe("fault");
  });
});

describe("parseShopDispatchContent", () => {
  it("reads shopKind and note from content JSON", () => {
    expect(
      parseShopDispatchContent({ shopKind: "planned", note: " changeover " })
    ).toEqual({ shopKind: "planned", note: "changeover", plannedType: null });
  });

  it("reads plannedType for 换模", () => {
    expect(
      parseShopDispatchContent({
        shopKind: "planned",
        note: "C29 转VR5002",
        plannedType: "mold"
      })
    ).toEqual({ shopKind: "planned", note: "C29 转VR5002", plannedType: "mold" });
  });

  it("reads issue shopKind", () => {
    expect(
      parseShopDispatchContent({ shopKind: "issue", note: "异响待查" })
    ).toEqual({ shopKind: "issue", note: "异响待查", plannedType: null });
  });

  it("returns nulls for empty content", () => {
    expect(parseShopDispatchContent({})).toEqual({
      shopKind: null,
      note: null,
      plannedType: null
    });
  });
});

describe("presentShopDispatchProblem", () => {
  it("uses content.note as headline and drops the mirrored reporter comment", () => {
    const presented = presentShopDispatchProblem({
      note: "2号披风",
      comments: [
        {
          id: "c1",
          comment: "2号披风",
          createdAt: null,
          createdByName: "Test User"
        }
      ]
    });
    expect(presented.problemText).toBe("2号披风");
    expect(presented.followUpComments).toEqual([]);
  });

  it("keeps later comments that are not the mirrored note", () => {
    const presented = presentShopDispatchProblem({
      note: "液压泄漏",
      comments: [
        {
          id: "c1",
          comment: "液压泄漏",
          createdAt: null,
          createdByName: "Test User"
        },
        {
          id: "c2",
          comment: "已换密封圈",
          createdAt: null,
          createdByName: "明 小"
        }
      ]
    });
    expect(presented.problemText).toBe("液压泄漏");
    expect(presented.followUpComments.map((c) => c.id)).toEqual(["c2"]);
  });

  it("falls back to the first comment when note is empty", () => {
    const presented = presentShopDispatchProblem({
      note: null,
      comments: [
        {
          id: "c1",
          comment: "异响",
          createdAt: null,
          createdByName: "Test User"
        }
      ]
    });
    expect(presented.problemText).toBe("异响");
    expect(presented.followUpComments).toEqual([]);
  });
});

describe("deriveShopMachineStatus", () => {
  it("returns running when an open production event exists", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: true,
        openDispatches: [],
        isBlocked: false
      })
    ).toBe("running");
  });

  it("returns idle when nothing is open", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [],
        isBlocked: false
      })
    ).toBe("idle");
  });

  it("returns down for Open, Assigned, or In Progress fault", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: true,
        openDispatches: [
          { status: "Open", oeeImpact: "Down", shopKind: "fault" }
        ],
        isBlocked: false
      })
    ).toBe("down");

    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [
          { status: "Assigned", oeeImpact: "Down", shopKind: "fault" }
        ],
        isBlocked: false
      })
    ).toBe("down");

    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: true,
        openDispatches: [
          { status: "In Progress", oeeImpact: "Down", shopKind: "fault" }
        ],
        isBlocked: false
      })
    ).toBe("down");
  });

  it("returns break for break shopKind even when production was running", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [
          { status: "Open", oeeImpact: "No Impact", shopKind: "break" }
        ],
        isBlocked: false
      })
    ).toBe("break");
  });

  it("returns plannedDown for planned downtime", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [
          { status: "Open", oeeImpact: "Planned", shopKind: "planned" }
        ],
        isBlocked: false
      })
    ).toBe("plannedDown");
  });

  it("prefers down over break when both are open", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [
          { status: "Open", oeeImpact: "No Impact", shopKind: "break" },
          { status: "Assigned", oeeImpact: "Down", shopKind: "fault" }
        ],
        isBlocked: false
      })
    ).toBe("down");
  });

  it("returns down when blocked with no open dispatch", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [],
        isBlocked: true
      })
    ).toBe("down");
  });

  it("ignores non-blocking issue dispatches for status", () => {
    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: true,
        openDispatches: [
          { status: "Open", oeeImpact: "No Impact", shopKind: "issue" }
        ],
        isBlocked: false
      })
    ).toBe("running");

    expect(
      deriveShopMachineStatus({
        hasOpenProductionEvent: false,
        openDispatches: [
          { status: "Assigned", oeeImpact: "No Impact", shopKind: "issue" }
        ],
        isBlocked: false
      })
    ).toBe("idle");
  });
});

describe("mergeShopMachineStatus / Meter / 待开机", () => {
  it("maps Meter codes to physical statuses", () => {
    expect(mapMeterStatusCode("1")).toBe("running");
    expect(mapMeterStatusCode("0")).toBe("idle");
    expect(mapMeterStatusCode("2")).toBe("stopped");
    expect(mapMeterStatusCode("3")).toBe("stopped");
    expect(mapMeterStatusCode("4")).toBe("offline");
    expect(shopStatusFromMeterPhysical("running")).toBe("running");
    expect(shopStatusFromMeterPhysical("stopped")).toBe("idle");
    expect(shopStatusFromMeterPhysical("stopped", true)).toBe("standby");
    expect(shopStatusFromMeterPhysical("idle", true)).toBe("standby");
    expect(shopStatusFromMeterPhysical("offline", true)).toBe("offline");
  });

  it("normalizes machine ids and Index_ 单号", () => {
    expect(normalizeMeterMachineId(" t1 ")).toBe("T1");
    expect(normalizeMeterWorkOrder("WO-123")).toBe("WO-123");
    expect(normalizeMeterWorkOrder("NULL")).toBe(null);
    expect(normalizeMeterWorkOrder("-")).toBe(null);
  });

  const fault = { status: "Open", oeeImpact: "Down", shopKind: "fault" as const };
  const issue = { status: "Open", oeeImpact: "No Impact", shopKind: "issue" as const };
  const planned = { status: "Open", oeeImpact: "Planned", shopKind: "planned" as const };

  it("lets Meter running win over an open fault (shown as a 有问题 badge)", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "down",
        meterPhysical: "running",
        awaitingStart: true,
        openDispatches: [fault]
      })
    ).toBe("running");
    expect(hasOpenProblem([fault])).toBe(true);
    expect(hasOpenProblem([issue])).toBe(true);
    expect(hasOpenProblem([planned])).toBe(false);
  });

  it("names the reason when Meter says the machine is stopped", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "running",
        meterPhysical: "stopped",
        openDispatches: [issue]
      })
    ).toBe("down");
    expect(
      mergeShopMachineStatus({
        carbonStatus: "plannedDown",
        meterPhysical: "idle",
        openDispatches: [issue, planned]
      })
    ).toBe("plannedDown");
    expect(
      mergeShopMachineStatus({
        carbonStatus: "plannedDown",
        meterPhysical: "running",
        openDispatches: [planned]
      })
    ).toBe("running");
  });

  it("shows offline from Meter regardless of dispatches", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "down",
        meterPhysical: "offline",
        openDispatches: [fault]
      })
    ).toBe("offline");
  });

  it("flags 停机未报 after 24 minutes stopped with a work order and nothing reported", () => {
    const base = {
      carbonStatus: "idle" as const,
      meterPhysical: "stopped" as const,
      hasWorkOrder: true
    };
    expect(mergeShopMachineStatus({ ...base, notRunningMinutes: 23.9 })).toBe(
      "standby"
    );
    expect(mergeShopMachineStatus({ ...base, notRunningMinutes: 24 })).toBe(
      "unreported"
    );
    expect(
      mergeShopMachineStatus({
        ...base,
        notRunningMinutes: 90,
        hasWorkOrder: false
      })
    ).toBe("idle");
    expect(
      mergeShopMachineStatus({
        ...base,
        notRunningMinutes: 90,
        openDispatches: [issue]
      })
    ).toBe("down");
    expect(
      mergeShopMachineStatus({
        ...base,
        notRunningMinutes: 90,
        awaitingStart: true
      })
    ).toBe("awaitingStart");
  });

  it("falls back to Carbon status when Meter is unavailable", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "down",
        meterPhysical: null,
        openDispatches: [fault]
      })
    ).toBe("down");
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "unknown",
        awaitingStart: true
      })
    ).toBe("awaitingStart");
  });

  it("shows a machine that stopped answering its board as 停机", () => {
    const base = {
      carbonStatus: "idle" as const,
      meterPhysical: "stopped" as const,
      hasWorkOrder: true,
      notRunningMinutes: 3,
      machineSilent: true
    };
    expect(mergeShopMachineStatus(base)).toBe("down");
    expect(mergeShopMachineStatus({ ...base, awaitingStart: true })).toBe(
      "down"
    );
    expect(
      mergeShopMachineStatus({ ...base, openDispatches: [planned] })
    ).toBe("plannedDown");
    expect(
      mergeShopMachineStatus({ ...base, meterPhysical: "offline" })
    ).toBe("offline");
    expect(mergeShopMachineStatus({ ...base, machineSilent: false })).toBe(
      "standby"
    );

    expect(isMeterMachineSilent(null)).toBe(false);
    expect(isMeterMachineSilent(9.9)).toBe(false);
    expect(isMeterMachineSilent(10)).toBe(true);

    const machine = {
      status: "down" as const,
      meterMachineSilent: true,
      openDispatches: []
    };
    expect(isShopMachineSilentStop(machine)).toBe(true);
    expect(
      isShopMachineSilentStop({ ...machine, meterMachineSilent: false })
    ).toBe(false);
    expect(
      isShopMachineSilentStop({ ...machine, openDispatches: [fault] })
    ).toBe(false);
  });

  it("treats a board silent for NO_SIGNAL_MINUTES as 失联", () => {
    expect(isMeterSignalLost(null)).toBe(false);
    expect(isMeterSignalLost(9.9)).toBe(false);
    expect(isMeterSignalLost(10)).toBe(true);
    expect(formatShopAge(45.6)).toBe("45 分钟");
    expect(formatShopAge(169)).toBe("2 小时");
    expect(formatShopAge(9562)).toBe("6 天");
  });

  it("dates a stop from the newest non-running run of the status log", () => {
    expect(meterNotRunningSince([])).toBe(null);
    expect(
      meterNotRunningSince([
        { datetime: "2026-10-23T14:16:52Z", status: "running" },
        { datetime: "2026-10-23T14:16:43Z", status: "idle" }
      ])
    ).toBe(null);
    expect(
      meterNotRunningSince([
        { datetime: "2026-10-23T13:44:34Z", status: "stopped" },
        { datetime: "2026-10-23T13:44:17Z", status: "idle" },
        { datetime: "2026-10-23T13:42:51Z", status: "stopped" },
        { datetime: "2026-10-23T13:00:00Z", status: "running" }
      ])
    ).toBe("2026-10-23T13:42:51Z");
    expect(
      meterNotRunningSince([
        { datetime: "2026-10-23T13:44:34Z", status: "stopped" },
        { datetime: "2026-10-23T12:00:00Z", status: "idle" }
      ])
    ).toBe("2026-10-23T12:00:00Z");
    expect(
      minutesSince("2026-10-23T13:42:51Z", new Date("2026-10-23T14:06:51Z"))
    ).toBe(24);
    expect(minutesSince(null, new Date())).toBe(null);
  });

  it("applies 待开机 when not running", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "idle",
        awaitingStart: true
      })
    ).toBe("awaitingStart");
  });

  it("does not enter 待开机 when Meter says running", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "running",
        awaitingStart: true
      })
    ).toBe("running");
  });

  it("never shows a Meter stop as 停机 — 待机 with a work order, else 空闲", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "stopped",
        awaitingStart: false
      })
    ).toBe("idle");
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "stopped",
        hasWorkOrder: true
      })
    ).toBe("standby");
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "running",
        hasWorkOrder: true
      })
    ).toBe("running");
  });

  it("keeps 待开机 over 待机 when a work order is held", () => {
    expect(
      mergeShopMachineStatus({
        carbonStatus: "idle",
        meterPhysical: "idle",
        awaitingStart: true,
        hasWorkOrder: true
      })
    ).toBe("awaitingStart");
  });

  it("Complete 待开机 rule: Meter when available else productionEvent", () => {
    expect(
      isShopMachinePhysicallyRunning({
        meterAvailable: true,
        meterPhysical: "idle",
        hasOpenProductionEvent: true
      })
    ).toBe(false);
    expect(
      isShopMachinePhysicallyRunning({
        meterAvailable: true,
        meterPhysical: "running",
        hasOpenProductionEvent: false
      })
    ).toBe(true);
    expect(
      isShopMachinePhysicallyRunning({
        meterAvailable: false,
        meterPhysical: null,
        hasOpenProductionEvent: true
      })
    ).toBe(true);
    expect(
      isShopMachinePhysicallyRunning({
        meterAvailable: false,
        meterPhysical: null,
        hasOpenProductionEvent: false
      })
    ).toBe(false);
  });
});

describe("filterShopMachines / countShopStatuses / groupShopMachinesByArea", () => {
  const machines: ShopMachine[] = [
    machine({
      id: "1",
      name: "B",
      status: "running",
      departmentName: "Welding"
    }),
    machine({
      id: "2",
      name: "A",
      status: "idle",
      departmentName: "Welding"
    }),
    machine({ id: "3", name: "C", status: "down", departmentName: null }),
    machine({ id: "4", name: "D", status: "break", departmentName: null }),
    machine({ id: "5", name: "E", status: "down", departmentName: null }),
    machine({ id: "6", name: "F", status: "plannedDown", departmentName: null }),
    machine({ id: "7", name: "G", status: "unreported", departmentName: null })
  ];

  it("filters by running / down / all (down covers every stopped status)", () => {
    expect(filterShopMachines(machines, "all")).toHaveLength(7);
    expect(filterShopMachines(machines, "running").map((m) => m.id)).toEqual([
      "1"
    ]);
    expect(filterShopMachines(machines, "down").map((m) => m.id)).toEqual([
      "3",
      "5",
      "6",
      "7"
    ]);
  });

  it("counts statuses", () => {
    expect(countShopStatuses(machines)).toEqual({
      running: 1,
      idle: 1,
      standby: 0,
      break: 1,
      down: 2,
      plannedDown: 1,
      unreported: 1,
      awaitingStart: 0,
      offline: 0
    });
  });

  it("groups named areas before the untitled bucket", () => {
    const groups = groupShopMachinesByArea(machines);
    expect(groups.map((g) => g.area)).toEqual(["Welding", null]);
    expect(groups[0].machines.map((m) => m.name)).toEqual(["A", "B"]);
  });
});

describe("shopMachineSubtitle", () => {
  it("prefers description over process id", () => {
    expect(
      shopMachineSubtitle({
        description: "CNC mill",
        processes: ["proc-1"]
      })
    ).toBe("CNC mill");
  });

  it("falls back to the first process id", () => {
    expect(
      shopMachineSubtitle({ description: "  ", processes: ["proc-1"] })
    ).toBe("proc-1");
  });
});
