import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectPublicLink } from "../scripts/public-link-content.mjs";

const link = { name: "Выгрузи голову за 7 минут", url: "https://telegra.ph/article", material: true };
const response = { status: 200, url: link.url };
const article = `<article><h1>Выгрузи голову за 7 мин</h1><p>${"Инструкция и практика. ".repeat(50)}</p></article>`;

test("full matching Telegraph article accepts minor title punctuation and minute abbreviation", () => {
  assert.equal(inspectPublicLink(link, response, `<title>${link.name} — Telegraph</title>${article}`).ok, true);
  const decision = { ...link, name: "Не можешь принять решение? Вот проверенный способ" };
  assert.equal(inspectPublicLink(decision, response, article.replace("Выгрузи голову за 7 мин", `${decision.name} 💎`)).ok, true);
});

test("HTTP 200 with an unrelated article, placeholder or empty page fails", () => {
  for (const html of [article.replace("Выгрузи голову за 7 мин", "Посторонняя статья"),
    `<h1>${link.name}</h1><p>Материал готовится</p>`, `<title>${link.name}</title>`]) {
    assert.equal(inspectPublicLink(link, response, html).ok, false);
  }
});

test("matching title cannot disguise an off-site redirect or script-only article", () => {
  assert.equal(inspectPublicLink(link, { ...response, url: "https://wrong.example/article" }, article).ok, false);
  const fake = `<article><h1>${link.name}</h1><script>${"fake ".repeat(200)}</script></article>`;
  assert.equal(inspectPublicLink(link, response, fake).ok, false);
});

test("error pages and unexpected statuses fail; expected auth rejections pass", () => {
  assert.equal(inspectPublicLink({}, response, "<title>404 Not Found</title>").ok, false);
  assert.equal(inspectPublicLink({}, response, "ERR_NGROK_3200").ok, false);
  assert.equal(inspectPublicLink({}, { ...response, status: 503 }, "Unavailable").ok, false);
  assert.equal(inspectPublicLink({ expectedStatus: 401 }, { ...response, status: 401 }, "Invalid token").ok, true);
});
