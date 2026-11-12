import "./register-typescript.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(process.env, { STORAGE_DRIVER: "local", LOCAL_DATA_MODE: "memory", LIBRARY_ENABLED: "true",
  LIBRARY_LINK_SECRET: "page-test-secret-at-least-24-characters" });
const pageUrl = new URL("../app/library/[category]/[slug]/page.tsx", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/server" || specifier === "next/navigation") return { url: `test:${specifier}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:next/server") return { format: "module", source: "export async function connection() {}", shortCircuit: true };
    if (url === "test:next/navigation") return { format: "module", source: `
      export function notFound() { throw new Error("not-found"); }
      export function redirect(url) { throw Object.assign(new Error("redirect"), { destination: url }); }
    `, shortCircuit: true };
    if (url.startsWith("file:") && fileURLToPath(url) === fileURLToPath(pageUrl)) return { format: "module", source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText, shortCircuit: true };
    return next(url, context);
  },
});

const { default: MaterialPage } = await import(pageUrl);
const storage = await import("../lib/storage/index.ts");
const { createLibraryToken } = await import("../lib/security/library-token.ts");
const { markMaterialCompleted } = await import("../lib/library/progress.ts");
const materials = await storage.getActiveLibraryMaterials();
const props = (material, query = {}) => ({ params: Promise.resolve(material), searchParams: Promise.resolve(query) });

test("all active direct library pages open the current article without forwarding identity or completion query parameters", async () => {
  assert.ok(materials.length > 0);
  for (const material of materials) {
    for (const query of [{}, { token: "old-or-invalid-token", completed: "1" }]) {
      await assert.rejects(MaterialPage(props(material, query)), error => error.destination === material.url);
    }
  }
});

test("signed completion receipt retains progress and links directly to the current and next articles", async () => {
  const userId = "local-page-test-user";
  const [current, next] = materials.filter(material => material.category === "business");
  await storage.upsertUserLibraryProfile(userId, { recommended_material_ids: [current.id, next.id] });
  await markMaterialCompleted(userId, current);
  const token = createLibraryToken({ userId, materialId: current.id, category: current.category, slug: current.slug });
  const html = renderToStaticMarkup(await MaterialPage(props(current, { token, completed: "1" })));
  assert.ok(html.includes("Материал отмечен завершённым"));
  assert.ok(html.includes(`href="${current.url}"`));
  assert.ok(html.includes(`href="${next.url}"`));
  assert.ok(!html.includes("Материал готовится"));
  assert.ok(!html.includes("/api/library/next"));
});

test("inactive foundation materials still return not found", async () => {
  await assert.rejects(MaterialPage(props({ category: "life", slug: "ai-life-start" })), /not-found/);
});
