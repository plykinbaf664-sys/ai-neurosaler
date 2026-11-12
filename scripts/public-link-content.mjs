function plainText(value) {
  return value.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ").replace(/&(?:nbsp|amp|quot|#39);/g, " ").trim();
}

function normalizeTitle(value) {
  return plainText(value).toLowerCase().replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/минут(?:а|ы|у)?(?=\s|$)/gu, "мин");
}

// Availability alone cannot prove that a link opens the promised material.
export function inspectPublicLink(link, response, body) {
  const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
  const errors = [];
  if (response.status !== (link.expectedStatus ?? 200)) errors.push(`Unexpected HTTP ${response.status}`);
  if (/ERR_NGROK_\d+/.test(body) || /^(?:404(?:\s|$)|Page not found|Страница не найдена)/i.test(title || "")) errors.push("Error page");
  if (link.material) {
    const heading = body.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
    if (normalizeTitle(heading || title || "") !== normalizeTitle(link.name)) errors.push("Material title mismatch");
    const article = body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] || "";
    if (plainText(article).length < 500) errors.push("Full article not found");
    if (new URL(response.url).hostname !== new URL(link.url).hostname) errors.push("Material redirected to another host");
  }
  return { ok: errors.length === 0, ...(title ? { title } : {}), ...(errors.length ? { errors } : {}) };
}
