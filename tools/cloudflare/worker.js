/**
 * Реле Habitat/Footprint: Telegram webhook -> GitHub Actions (bot-poll.yml).
 *
 * Деплой: Cloudflare -> Workers & Pages -> Create -> Worker -> Edit code,
 * вставить этот файл, Save and deploy. Адрес: https://<имя>.<аккаунт>.workers.dev
 *
 * Секреты Worker (Settings -> Variables and Secrets -> Secrets):
 *   TELEGRAM_WEBHOOK_SECRET — тот же секрет, что передан в setWebhook
 *                             (GitHub secret TELEGRAM_WEBHOOK_SECRET);
 *   GITHUB_PAT              — fine-grained токен GitHub: только репозиторий
 *                             habitat-footprint, право Actions: Read and write;
 *   NOTIFY_SECRET           — общий ключ для POST /notify (сигнал PWA о новых точках).
 * Переменные (Variables, не секреты):
 *   GITHUB_REPO    — "ikotlov-ux/habitat-footprint";
 *   BOT_CHAT_ID    — "-5503187362" (фильтр чата; можно не задавать);
 *   GITHUB_WORKFLOW — имя workflow, по умолчанию "bot-poll.yml".
 *
 * Токен Telegram бота здесь НЕ хранится: Worker только запускает GitHub Actions,
 * где все токены лежат в GitHub Secrets.
 */

const COMMANDS = new Set(["today", "week", "total", "help"]);

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === "/" || path === "/telegram") return telegramWebhook(request, env);
    if (path === "/notify") return notify(request, env);
    return new Response("Not found", { status: 404 });
  },
};

async function telegramWebhook(request, env) {
  // Telegram всегда должен получить 200, иначе будет повторять доставку.
  const secret = request.headers.get("x-telegram-bot-api-secret-token");
  if (!secret || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response("forbidden", { status: 403 });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("ok");
  }
  const message = update && update.message;
  if (message) {
    const chatId = String((message.chat || {}).id ?? "");
    const chatAllowed = !env.BOT_CHAT_ID || chatId === String(env.BOT_CHAT_ID);
    if (chatAllowed && commandFromText(message.text)) {
      try {
        await dispatch(env, {
          update: { update_id: update.update_id, text: message.text, chat_id: chatId },
        });
      } catch (error) {
        console.error("GitHub dispatch failed:", error && error.message);
      }
    }
  }
  return new Response("ok");
}

async function notify(request, env) {
  // Сигнал PWA: данные загружены в облако, обновить кеш бота.
  const secret = request.headers.get("x-notify-secret");
  if (!secret || secret !== env.NOTIFY_SECRET) {
    return new Response("forbidden", { status: 403 });
  }
  try {
    await dispatch(env, { notify: true });
    return new Response("ok");
  } catch (error) {
    console.error("GitHub dispatch failed:", error && error.message);
    return new Response("dispatch failed", { status: 502 });
  }
}

function commandFromText(text) {
  if (typeof text !== "string") return null;
  const match = text.trim().match(/^\/([A-Za-z]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/);
  if (!match) return null;
  const name = match[1].toLowerCase();
  return COMMANDS.has(name) ? name : null;
}

async function dispatch(env, clientPayload) {
  const repo = env.GITHUB_REPO || "ikotlov-ux/habitat-footprint";
  const workflow = env.GITHUB_WORKFLOW || "bot-poll.yml";
  const response = await fetch(
    `https://api.github.com/repos/${repo}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_PAT}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "habitat-footprint-worker",
      },
      body: JSON.stringify({
        event_type: "webhook-command",
        client_payload: clientPayload,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
}
