import { pathToFileURL } from "node:url";
import process from "node:process";

const route = "/api/traffic/v1/engagement";
const views = new Set(["catalogue", "queue", "assigned", "digest", "case"]);
const maxCommandBytes = 16 * 1024;

function engagementUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Set REVENUE_ENGAGEMENT_ORIGIN to the Revenue OS origin.");
  }
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use an HTTPS origin or a literal loopback address for local testing.");
  }
  return new URL(route, url);
}

async function readCommand(input) {
  const chunks = [];
  let length = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > maxCommandBytes) throw new Error("Command exceeds 16 KiB.");
    chunks.push(bytes);
  }
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Error("Provide one UTF-8 JSON command object on stdin.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Provide one JSON command object on stdin.");
  }
  return value;
}

export async function runEngagement(args, {
  env = process.env, input = process.stdin, request = globalThis.fetch,
} = {}) {
  const [action, telegramId] = args;
  if ((!views.has(action) && action !== "command") || args.length !== (action === "case" ? 2 : 1)) {
    throw new Error("Usage: node scripts/revenue-engagement.mjs catalogue|queue|assigned|digest|case TELEGRAM_ID|command");
  }
  const url = engagementUrl(env.REVENUE_ENGAGEMENT_ORIGIN);
  const token = env.REVENUE_ENGAGEMENT_TOKEN;
  if (!/^th1_[A-Za-z0-9_-]{43}$/.test(token ?? "")) {
    throw new Error("Set REVENUE_ENGAGEMENT_TOKEN via the configured secret store.");
  }
  const options = {
    method: action === "command" ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  };
  if (action === "command") {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(await readCommand(input));
  } else {
    url.searchParams.set("view", action);
    if (action === "case") {
      if (!/^[1-9][0-9]{0,18}$/.test(telegramId)) throw new Error("Use a positive decimal Telegram ID.");
      url.searchParams.set("telegramId", telegramId);
    }
  }
  let response;
  try {
    response = await request(url, options);
  } catch {
    throw new Error("Revenue OS request failed. An interrupted command can be retried with the same commandId and payload.");
  }
  let value;
  try {
    value = await response.json();
  } catch {
    throw new Error("Revenue OS returned an unexpected response (HTTP " + response.status + ").");
  }
  return { ok: response.ok, status: response.status, value };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await runEngagement(process.argv.slice(2));
    console.log(JSON.stringify(result.value));
    if (!result.ok) {
      console.error("Revenue OS request returned HTTP " + result.status + ".");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
