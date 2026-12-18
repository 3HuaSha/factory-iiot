// Long-poll Telegram getUpdates and forward each update to Carbon's webhook
// route, so the bot works on a server with no public inbound address.
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const target =
  process.env.RELAY_TARGET ??
  "http://erp:3000/api/integrations/telegram/webhook";
const api = `https://api.telegram.org/bot${token}`;

if (!token || !secret) {
  console.error("TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET are required");
  process.exit(1);
}

const log = (msg, extra = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tg(method, body, timeoutMs = 15_000) {
  const res = await fetch(`${api}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`${method}: ${json.description}`);
  return json.result;
}

async function forward(update) {
  const res = await fetch(target, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": secret
    },
    body: JSON.stringify(update),
    signal: AbortSignal.timeout(30_000)
  });
  return res.status;
}

async function main() {
  // getUpdates is refused while a webhook is set.
  for (;;) {
    try {
      const me = await tg("getMe", {});
      await tg("deleteWebhook", { drop_pending_updates: false });
      log("relay started", { bot: me.username, target });
      break;
    } catch (err) {
      log("startup failed, retrying", { error: String(err.cause?.code ?? err.message) });
      await sleep(10_000);
    }
  }

  let offset = 0;
  for (;;) {
    let updates;
    try {
      updates = await tg(
        "getUpdates",
        {
          offset,
          timeout: 50,
          allowed_updates: ["message", "callback_query", "my_chat_member"]
        },
        65_000
      );
    } catch (err) {
      log("getUpdates failed", { error: String(err.cause?.code ?? err.message) });
      await sleep(5_000);
      continue;
    }

    for (const update of updates) {
      // Only advance past an update once Carbon accepted it; 401/503/5xx
      // mean config or availability problems, so retry the same update.
      for (;;) {
        try {
          const status = await forward(update);
          if (status < 500 && status !== 401) break;
          log("webhook rejected update, retrying", { status, id: update.update_id });
        } catch (err) {
          log("webhook unreachable, retrying", { error: String(err.cause?.code ?? err.message) });
        }
        await sleep(5_000);
      }
      offset = update.update_id + 1;
    }
  }
}

main();
