// Loaded only by the disposable pilot's CLI subprocesses.
const origin = new URL(process.env.REVENUE_PILOT_ORIGIN);
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port || origin.pathname !== "/"
    || origin.username || origin.password || origin.search || origin.hash) {
  throw new Error("Pilot CLI requires an explicit loopback origin");
}

const allowedRoutes = new Set([
  "POST /api/traffic/v1/observations",
  "GET /api/traffic/v1/engagement?view=digest",
  "GET /api/traffic/v1/engagement?view=catalogue",
  "POST /api/traffic/v1/engagement",
]);
const sheetRange = "'Воронка — экспорт'!A2:K18";
const sheetUrl = new URL("/v4/spreadsheets/pilot-tracker/values/" + encodeURIComponent(sheetRange), "https://sheets.googleapis.com");
sheetUrl.searchParams.set("majorDimension", "ROWS");
sheetUrl.searchParams.set("valueRenderOption", "UNFORMATTED_VALUE");

const localFetch = globalThis.fetch;
globalThis.fetch = async (resource, options) => {
  const url = new URL(resource);
  const method = options?.method;
  const route = method + " " + url.pathname + url.search;
  if (url.origin === origin.origin && !url.username && !url.password && !url.hash
    && (allowedRoutes.has(route) || route === "GET /api/traffic/v1/engagement?view=case&telegramId=990002430")) {
    return localFetch(url, { ...options, redirect: "error" });
  }
  const sheetsMode = process.env.REVENUE_PILOT_SHEETS;
  if (sheetsMode && url.href === sheetUrl.href && method === "GET" && options.redirect === "error"
    && new Headers(options.headers).get("authorization") === "Bearer synthetic.sheets-token") {
    if (sheetsMode === "unavailable") return new Response(null, { status: 503 });
    if (sheetsMode === "aggregate") return Response.json({
      range: sheetRange,
      majorDimension: "ROWS",
      values: [
        ["Источник", "Контакты People", "Ответили (люди)", "Лиды (люди)", "Квалифицированы (люди)",
          "Встречи (люди)", "Продажи (сделки)", "С оплатой (сделки)", "Получено ₽", "Получено USD",
          "Остаток согласованного ₽"],
        ...Array.from({ length: 15 }, (_, i) => ["Synthetic source " + i]),
        ["ИТОГО", 6, "", 0, 0, 1, 1, 1, 5.25, 8],
      ],
    });
  }
  throw new Error("Pilot CLI request fell outside the loopback and synthetic Sheets allowlist");
};
