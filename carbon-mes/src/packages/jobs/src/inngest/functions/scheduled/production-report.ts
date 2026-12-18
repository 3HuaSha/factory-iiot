/**
 * Daily production report for the plant manager, on Telegram.
 *
 * 08:45 Toronto (after baoshu-sync) for the previous production date, or on
 * demand with event `carbon/production-report.send` (`data.date`, and
 * `data.dryRun` to only log the text). The numbers are computed here from
 * Carbon's own tables; Qwen only writes the analysis around them, and a
 * plain summary goes out if it does not answer.
 *
 *  - Output per machine / order: productionQuantity rows keyed by date in
 *    notes (`MM|machine|date|shift|index`, `BS|entry|machine|date|shift…`).
 *  - Orders completed / created that day: job.
 *  - Breakdowns: maintenanceDispatch opened that day.
 *  - QC: nonConformance opened that day.
 */
import {
  DASHSCOPE_API_KEY,
  DASHSCOPE_BASE_URL,
  PRODUCTION_REPORT_TELEGRAM_CHAT_IDS,
  TELEGRAM_BOT_TOKEN
} from "@carbon/env";
import { sendTelegramMessage } from "@carbon/lib/telegram.server";
import { inngest } from "../../client";
import { BAOSHU_NOTE_PREFIX, carbonQueries, first, parseIndex } from "./production-sync";

// Qwen (Alibaba Model Studio, OpenAI-compatible), tried in order.
const QWEN_MODELS = ["qwen3.8-max-0902", "qwen3.8-flash"];
const QWEN_TIMEOUT_MS = 120_000;
// Telegram rejects messages over 4096 characters.
const TELEGRAM_LIMIT = 3900;
const DAY_MS = 24 * 60 * 60 * 1000;

type QuantityRow = {
  jobOperationId: string;
  type: "Production" | "Scrap" | "Rework";
  quantity: number;
  notes: string;
};

/** UTC instant of local midnight starting `date` in `timeZone`. */
function localMidnight(date: string, timeZone: string) {
  const guess = Date.parse(`${date}T00:00:00Z`);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    })
      .formatToParts(new Date(guess))
      .map((p) => [p.type, p.value])
  );
  const asLocal = Date.parse(
    `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`
  );
  return new Date(guess - (asLocal - guess));
}

/** Machine, date and shift from a quantity row's notes key (MM or BS). */
function rowKey(notes: string): {
  source: "报数" | "计数器";
  machine?: string;
  date?: string;
  shift?: string;
  category?: string;
} {
  const parts = notes.split(" · ")[0]!.split("|");
  if (parts[0] === BAOSHU_NOTE_PREFIX) {
    // Scrap rows carry the 报数 category label right after the key.
    const category = parts[5] ? notes.split(" · ")[1] : undefined;
    return { source: "报数", machine: parts[2], date: parts[3], shift: parts[4], category };
  }
  return { source: "计数器", machine: parts[1], date: parts[2], shift: parts[3] };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number) => (whole > 0 ? round1((part / whole) * 100) : null);

async function collectFacts(date: string) {
  const { table, must, selectIn, selectAll } = carbonQueries();
  const companyId = first(
    await must<{ id: string }[]>("company", table("company").select("id")),
    "company"
  ).id;
  const location = first(
    await must<{ timezone: string | null }[]>(
      "location",
      table("location").select("timezone").eq("companyId", companyId).limit(1)
    ),
    "location"
  );
  const timeZone = location.timezone || "America/Toronto";
  const dayStart = localMidnight(date, timeZone);
  const dayEnd = new Date(dayStart.getTime() + DAY_MS);

  const workCenterName = new Map(
    (
      await must<{ id: string; name: string }[]>(
        "workCenter",
        table("workCenter").select("id, name").eq("companyId", companyId)
      )
    ).map((wc) => [wc.id, wc.name])
  );

  // Output for the report day.
  const dayRows: (QuantityRow & ReturnType<typeof rowKey>)[] = [];
  for (const row of await selectAll<QuantityRow>("quantities", () =>
    table("productionQuantity")
      .select("id, jobOperationId, type, quantity, notes")
      .eq("companyId", companyId)
      .or(`notes.like.MM|*|${date}|*,notes.like.${BAOSHU_NOTE_PREFIX}|*|${date}|*`)
      .order("id")
  )) {
    const key = rowKey(row.notes);
    if (key.date === date) dayRows.push({ ...row, quantity: Number(row.quantity), ...key });
  }
  const orderByOp = new Map<string, string>();
  for (const op of await selectIn<{ id: string; description: string | null; job: { jobId: string } | null }>(
    "operations",
    [...new Set(dayRows.map((r) => r.jobOperationId))],
    (part) => table("jobOperation").select("id, description, job(jobId)").in("id", part)
  )) {
    orderByOp.set(op.id, op.job?.jobId ?? parseIndex((op.description ?? "").split(" · ").pop())?.order ?? "?");
  }

  const total = (list: typeof dayRows, type: string) =>
    list.filter((r) => r.type === type).reduce((sum, r) => sum + r.quantity, 0);
  const good = total(dayRows, "Production");
  const scrap = total(dayRows, "Scrap");

  const byMachine = new Map<string, { good: number; scrap: number; orders: Set<string>; shifts: Set<string>; fromBaoshu: number; fromMeter: number }>();
  for (const r of dayRows) {
    const machine = r.machine ?? "?";
    const m = byMachine.get(machine) ?? { good: 0, scrap: 0, orders: new Set(), shifts: new Set(), fromBaoshu: 0, fromMeter: 0 };
    if (r.type === "Production") {
      m.good += r.quantity;
      if (r.source === "报数") m.fromBaoshu++;
      else m.fromMeter++;
    }
    if (r.type === "Scrap") m.scrap += r.quantity;
    m.orders.add(orderByOp.get(r.jobOperationId) ?? "?");
    if (r.shift) m.shifts.add(r.shift);
    byMachine.set(machine, m);
  }
  const machines = [...byMachine.entries()]
    .map(([machine, m]) => ({
      machine,
      good: m.good,
      scrap: m.scrap,
      scrapRatePct: pct(m.scrap, m.good + m.scrap),
      orders: [...m.orders].sort(),
      shifts: [...m.shifts].sort(),
      source: m.fromMeter === 0 ? "报数" : m.fromBaoshu === 0 ? "计数器（未报数）" : "报数+计数器"
    }))
    .sort((a, b) => a.machine.localeCompare(b.machine, "en", { numeric: true }));

  const scrapReasons = new Map<string, number>();
  for (const r of dayRows) {
    if (r.type === "Scrap") scrapReasons.set(r.category ?? "未分类", (scrapReasons.get(r.category ?? "未分类") ?? 0) + r.quantity);
  }

  // Orders.
  type Job = { id: string; jobId: string; quantity: number | null; status: string; item: { name: string | null } | null };
  const JOB_COLUMNS = "id, jobId, quantity, status, item(name)";
  const completedJobs = await must<Job[]>(
    "completed jobs",
    table("job").select(JOB_COLUMNS).eq("companyId", companyId)
      .gte("completedDate", dayStart.toISOString()).lt("completedDate", dayEnd.toISOString())
  );
  const newJobs = await must<Job[]>(
    "new jobs",
    table("job").select(JOB_COLUMNS).eq("companyId", companyId)
      .gte("createdAt", dayStart.toISOString()).lt("createdAt", dayEnd.toISOString())
  );
  const machinesByJob = new Map<string, string[]>();
  for (const op of await selectIn<{ jobId: string; workCenterId: string | null }>(
    "job machines",
    [...completedJobs, ...newJobs].map((j) => j.id),
    (part) => table("jobOperation").select("jobId, workCenterId").in("jobId", part)
  )) {
    const name = op.workCenterId ? workCenterName.get(op.workCenterId) : undefined;
    if (!name) continue;
    machinesByJob.set(op.jobId, [...new Set([...(machinesByJob.get(op.jobId) ?? []), name])]);
  }
  const jobFacts = (jobs: Job[]) =>
    jobs.map((j) => ({
      order: j.jobId,
      product: j.item?.name ?? null,
      orderQuantity: j.quantity,
      machines: machinesByJob.get(j.id) ?? []
    }));

  // Breakdowns.
  type Dispatch = {
    maintenanceDispatchId: string;
    status: string;
    oeeImpact: string | null;
    severity: string | null;
    workCenterId: string | null;
    content: { shopKind?: string; note?: string } | null;
    duration: number | null;
    actualFailureModeId: string | null;
    suspectedFailureModeId: string | null;
    createdAt: string;
  };
  const failureMode = new Map(
    (
      await must<{ id: string; name: string }[]>(
        "failure modes",
        table("maintenanceFailureMode").select("id, name").eq("companyId", companyId)
      )
    ).map((f) => [f.id, f.name])
  );
  const dispatches = await must<Dispatch[]>(
    "maintenance",
    table("maintenanceDispatch")
      .select("maintenanceDispatchId, status, oeeImpact, severity, workCenterId, content, duration, actualFailureModeId, suspectedFailureModeId, createdAt")
      .eq("companyId", companyId)
      .gte("createdAt", dayStart.toISOString())
      .lt("createdAt", dayEnd.toISOString())
      .order("createdAt")
  );
  const describe = (d: Dispatch) => ({
    id: d.maintenanceDispatchId,
    machine: d.workCenterId ? (workCenterName.get(d.workCenterId) ?? "?") : "?",
    kind: d.content?.shopKind ?? null,
    note: d.content?.note?.slice(0, 160) ?? null,
    failureMode: failureMode.get(d.actualFailureModeId ?? d.suspectedFailureModeId ?? "") ?? null,
    status: d.status,
    impact: d.oeeImpact,
    repairMinutes: d.duration
  });
  // Planned work (mold changes, samples) is not a breakdown.
  const isBreakdown = (d: Dispatch) => d.content?.shopKind !== "planned" && d.oeeImpact !== "Planned";
  const breakdowns = dispatches.filter(isBreakdown);
  const breakdownsByMachine = new Map<string, number>();
  for (const d of breakdowns) {
    const name = d.workCenterId ? (workCenterName.get(d.workCenterId) ?? "?") : "?";
    breakdownsByMachine.set(name, (breakdownsByMachine.get(name) ?? 0) + 1);
  }

  // QC issues (empty until QC logs them in Carbon).
  const qualityIssues = await must<{ nonConformanceId: string; name: string | null; description: string | null; status: string; priority: string | null }[]>(
    "quality",
    table("nonConformance")
      .select("nonConformanceId, name, description, status, priority")
      .eq("companyId", companyId)
      .gte("createdAt", dayStart.toISOString())
      .lt("createdAt", dayEnd.toISOString())
  );

  return {
    reportDate: date,
    counts: {
      machines: machines.length,
      ordersCompleted: completedJobs.length,
      ordersStarted: newJobs.length,
      breakdowns: breakdowns.length
    },
    output: {
      goodPieces: good,
      scrapPieces: scrap,
      scrapRatePct: pct(scrap, good + scrap),
      machinesWithOutput: machines.length,
      note: "良品以工人报数为准；还没报数的班暂用机器计数器（C 机已按报数穴数修正）。"
    },
    machines,
    topScrapReasons: [...scrapReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([reason, pieces]) => ({ reason, pieces })),
    ordersCompleted: jobFacts(completedJobs),
    ordersStarted: jobFacts(newJobs),
    maintenance: {
      breakdowns: breakdowns.map(describe),
      plannedWork: dispatches.length - breakdowns.length,
      breakdownsPerMachine: [...breakdownsByMachine.entries()].sort((a, b) => b[1] - a[1]).map(([machine, count]) => ({ machine, count })),
      stillOpen: breakdowns.filter((d) => !["Completed", "Cancelled", "Canceled"].includes(d.status)).length
    },
    qualityIssues: qualityIssues.map((q) => ({ id: q.nonConformanceId, title: q.name, detail: q.description?.slice(0, 160) ?? null, status: q.status, priority: q.priority }))
  };
}

type Facts = Awaited<ReturnType<typeof collectFacts>>;

const PROMPT = `你是一家塑料管、盖注塑与组装工厂的生产分析助理。下面是 Carbon 系统算好的「前一天」生产数据（JSON）。
请用简体中文为生产总管写一份 Telegram 日报，要求：
- 只使用 JSON 里的数字和事实，不要自己计算新的数字，也不要编造；数据里没有的就说没有。
- 不要写标题（标题已经有了），直接从「一句话总结」开始，再分小节：产量与报废、订单、设备与维修、质量、需要关注的事（3–5 条，最重要的放前面，写清楚哪台机、哪张单）。
- 订单小节：完成和新开的订单各写数量，再列出最重要的几张（订单号 + 机台），不要全部罗列。
- 机台名、订单号原样保留。纯文本，可以用少量 emoji 和「•」列表，不要用 Markdown 的 * # 符号。
- 全文不超过 1800 字。`;

const HTML_PROMPT = `你是工厂生产数据可视化助理。为生产总管写一份「前一天生产日报」的单文件 HTML 页面，手机和电脑都能看。
硬性要求：
- 只输出完整 HTML（<!doctype html> 开头），不要任何解释，也不要用 \`\`\` 包起来。
- 页面里已经会有 <script>const DATA = {...}</script>（结构和下面给你的 JSON 完全一样），图表和表格里的每个数字都必须用 JavaScript 从 DATA 里读取，绝对不要把数字手写进页面，也不要在页面里再声明或复制 DATA（不要写 const DATA = ...）。
- 图表只用 Chart.js：<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>，不要引用任何其他外部脚本、字体或图片，不要发任何网络请求。
- 只讲这一天，不做多天比较。只放三张图：各机台良品（取前 15）、主要报废原因、各机台维修次数（DATA.maintenance.breakdownsPerMachine）。
- 顶部放关键数字卡片（良品、报废、报废率、完成订单、新开订单、维修次数、未关维修单）。
- 然后是中文分析，分小节：一句话总结、产量与报废、订单（数量 + 最重要的几张）、设备与维修、质量（DATA.qualityIssues，为空就说没有记录）、需要关注的事（3–5 条，最重要的放前面，写清机台、订单号）。分析文字里的数字只能来自下面 JSON，不要自己计算新数字。
- 页面底部放各机台明细表（机台、良品、报废、报废率、订单、来源）。
- 简洁专业的样式，中文，白底。`;

type QwenMessage = { role: "system" | "user"; content: string };

async function callQwen(
  messages: QwenMessage[],
  maxTokens?: number,
  timeoutMs = QWEN_TIMEOUT_MS
): Promise<{ text: string; model: string } | null> {
  const key = DASHSCOPE_API_KEY?.trim();
  const base = DASHSCOPE_BASE_URL?.trim().replace(/\/+$/, "");
  if (!key || !base) return null;
  for (const model of QWEN_MODELS) {
    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      // Thinking mode is on by default and spends minutes before the first word.
      body: JSON.stringify({ model, temperature: 0.3, max_tokens: maxTokens, enable_thinking: false, messages })
    }).catch(() => null);
    if (!response?.ok) continue;
    const body = (await response.json().catch(() => null)) as {
      choices?: { message?: { content?: string } }[];
    } | null;
    const text = body?.choices?.[0]?.message?.content?.trim();
    if (text) return { text, model };
  }
  return null;
}

/**
 * What the model reads: same structure as DATA, with the long lists cut to
 * what matters (the page itself gets the full DATA).
 */
function forModel(facts: Facts) {
  const top = [...facts.machines].sort((a, b) => b.good - a.good).slice(0, 15);
  const worst = facts.machines
    .filter((m) => m.scrap > 0)
    .sort((a, b) => (b.scrapRatePct ?? 0) - (a.scrapRatePct ?? 0))
    .slice(0, 10);
  const orders = (list: Facts["ordersCompleted"]) => list.slice(0, 15).map((o) => ({ order: o.order, machines: o.machines }));
  return {
    ...facts,
    machines: [...new Map([...top, ...worst].map((m) => [m.machine, m])).values()],
    ordersCompleted: orders(facts.ordersCompleted),
    ordersStarted: orders(facts.ordersStarted),
    maintenance: {
      ...facts.maintenance,
      breakdowns: facts.maintenance.breakdowns.map((b) => ({
        machine: b.machine,
        note: b.note?.slice(0, 60) ?? null,
        status: b.status,
        repairMinutes: b.repairMinutes
      }))
    }
  };
}

const MODEL_NOTE =
  "（machines、ordersCompleted、ordersStarted 只给了重点几条，总数看 counts；页面里的 DATA 是完整数据。）";

async function writeWithQwen(facts: Facts) {
  return callQwen([
    { role: "system", content: PROMPT },
    { role: "user", content: `${MODEL_NOTE}\n${JSON.stringify(forModel(facts))}` }
  ]);
}

/**
 * The charted HTML report. Qwen designs the page; the numbers come from the
 * DATA block injected here, and only Chart.js from jsDelivr may load.
 */
async function writeHtmlWithQwen(facts: Facts): Promise<string | null> {
  const written = await callQwen(
    [
      { role: "system", content: HTML_PROMPT },
      { role: "user", content: `${MODEL_NOTE}\n${JSON.stringify(forModel(facts))}` }
    ],
    16_000,
    300_000
  );
  let html = written?.text.replace(/^```(?:html)?\s*/i, "").replace(/```\s*$/, "").trim();
  if (!html || !/<html[\s>]/i.test(html)) return null;
  // Any other external script would run on the managers' phones; drop it.
  html = html.replace(/<script\b[^>]*\bsrc=["'](?!https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js@)[^"']*["'][^>]*>\s*<\/script>/gi, "");
  // Qwen tends to paste the (shortened) data it was given into the page as
  // its own `const DATA`; a second declaration would stop the charts from
  // running, so retire it and let the page use the full DATA injected below.
  html = html.replace(/\b(?:const|let|var)\s+DATA\s*=/g, "const DATA_FROM_MODEL =");
  const data = `<script>const DATA = ${JSON.stringify(facts).replace(/</g, "\\u003c")};</script>`;
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (head) => `${head}\n${data}`)
    : `${data}\n${html}`;
}

/** Telegram sendDocument (multipart); the shared lib only sends text. */
async function sendTelegramDocument(chatId: string, filename: string, content: string, caption: string) {
  const token = TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", caption);
  form.append("document", new Blob([content], { type: "text/html" }), filename);
  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
  const body = (await response.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
  if (!body?.ok) throw new Error(`Telegram sendDocument: ${body?.description ?? response.status}`);
}

/** Key numbers: the caption under the charted file, or the fallback message. */
function keyNumbers(facts: Facts) {
  const o = facts.output;
  return [
    `良品 ${o.goodPieces.toLocaleString()}，报废 ${o.scrapPieces.toLocaleString()}（${o.scrapRatePct ?? "—"}%）`,
    `完成订单 ${facts.ordersCompleted.length} 张，新开 ${facts.ordersStarted.length} 张`,
    `维修 ${facts.maintenance.breakdowns.length} 次（${facts.maintenance.breakdownsPerMachine.slice(0, 3).map((m) => `${m.machine} ${m.count}`).join("，") || "无"}），未关闭 ${facts.maintenance.stillOpen} 张`,
    `主要报废原因：${facts.topScrapReasons.slice(0, 3).map((r) => `${r.reason} ${r.pieces}`).join("，") || "无"}`,
    `质量问题：${facts.qualityIssues.length} 条`
  ].join("\n");
}

function splitMessage(text: string) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > TELEGRAM_LIMIT) {
    const cut = rest.lastIndexOf("\n", TELEGRAM_LIMIT);
    const at = cut > TELEGRAM_LIMIT / 2 ? cut : TELEGRAM_LIMIT;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export const productionReportFunction = inngest.createFunction(
  { id: "production-report", retries: 1, concurrency: { limit: 1 } },
  // Daily send paused; restore { cron: "TZ=America/Toronto 45 8 * * *" } to turn it back on.
  [{ event: "carbon/production-report.send" }],
  async ({ event, step, logger }) => {
    const data = (event?.data ?? {}) as { date?: string; dryRun?: boolean };
    const date =
      data.date ??
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date(Date.now() - DAY_MS));

    const facts = await step.run("collect", () => collectFacts(date));
    // One message: the charted page (analysis inside) with the key numbers as
    // its caption. Only when Qwen cannot write the page does a text report go
    // out instead.
    const html = await step.run("write-html", () => writeHtmlWithQwen(facts).catch(() => null));
    const filename = `生产日报-${date}.html`;
    const caption = `📋 生产日报 ${date}\n${keyNumbers(facts)}\n\n👉 点开文件查看图表和分析`;
    const fallback = html
      ? null
      : await step.run("write-text", async () => {
          const ai = await writeWithQwen(facts);
          return ai
            ? { text: `📋 生产日报 ${date}\n\n${ai.text}`, model: ai.model }
            : { text: `📋 生产日报 ${date}（AI 分析暂不可用）\n${keyNumbers(facts)}`, model: null };
        });

    const chatIds = (PRODUCTION_REPORT_TELEGRAM_CHAT_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (data.dryRun || chatIds.length === 0) {
      // Kept in the container for a look before anything is sent.
      if (html) await import("node:fs/promises").then((fs) => fs.writeFile(`/tmp/${filename}`, html));
      const text = fallback?.text ?? caption;
      logger.info("production report (not sent)", { date, htmlBytes: html?.length ?? 0, text });
      return { date, sent: 0, htmlBytes: html?.length ?? 0, reason: data.dryRun ? "dry run" : "PRODUCTION_REPORT_TELEGRAM_CHAT_IDS is not set", text };
    }
    const sent = await step.run("send", async () => {
      for (const chatId of chatIds) {
        if (html) {
          await sendTelegramDocument(chatId, filename, html, caption);
        } else {
          for (const part of splitMessage(fallback!.text)) {
            await sendTelegramMessage({ chatId, text: part, force: true });
          }
        }
      }
      return chatIds.length;
    });
    return { date, sent, htmlBytes: html?.length ?? 0, textModel: fallback?.model ?? null };
  }
);
