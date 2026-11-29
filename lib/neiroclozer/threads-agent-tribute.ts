import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

function configuredPositiveInteger(value?: string) {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function getTributeReceiptSettings() {
  const key = process.env.THREADS_AGENT_TRIBUTE_API_KEY?.trim();
  const productId = configuredPositiveInteger(process.env.THREADS_AGENT_TRIBUTE_PRODUCT_ID?.trim());
  const amount = configuredPositiveInteger(process.env.THREADS_AGENT_TRIBUTE_PRICE_KOPECKS?.trim());
  return key && productId && amount && amount <= 2_147_483_647 && process.env.TELEGRAM_TEST_MODE !== "true"
    ? { key, productId, amount } : null;
}

export function getTributeCheckout() {
  if (process.env.THREADS_AGENT_TRIBUTE_ENABLED !== "true") return null;
  const settings = getTributeReceiptSettings();
  if (!settings) return null;
  try {
    const url = new URL(process.env.THREADS_AGENT_TRIBUTE_MINI_APP_URL?.trim() ?? "");
    const start = url.searchParams.get("startapp");
    if (url.origin !== "https://t.me" || url.username || url.password || url.hash ||
      !["/tribute/app", "/tribute_bot/app"].includes(url.pathname) ||
      Array.from(url.searchParams).length !== 1 || !start || !/^[A-Za-z0-9_-]{1,128}$/.test(start)) return null;
    return { productId: settings.productId, amount: settings.amount, url: url.href };
  } catch {
    return null;
  }
}

export function hasTributeSignature(bytes: Uint8Array, signature: string | null, key: string) {
  return Boolean(signature && /^[0-9a-f]{64}$/i.test(signature) &&
    timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha256", key).update(bytes).digest()));
}

export async function verifyTributeProduct(checkout: NonNullable<ReturnType<typeof getTributeCheckout>>) {
  const settings = getTributeReceiptSettings();
  if (!settings) return false;
  try {
    const response = await fetch(`https://tribute.tg/api/v1/products/${checkout.productId}`, {
      headers: { "Api-Key": settings.key, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(2400),
    });
    if (!response.ok) return false;
    const product = await response.json() as {
      id?: number; type?: string; status?: string; amount?: number; currency?: string; link?: string;
    };
    return product.id === checkout.productId && product.type === "digital" &&
      (product.status === "approved" || product.status === "new") &&
      product.amount === checkout.amount && product.currency?.toUpperCase() === "RUB" &&
      new URL(product.link ?? "").href === checkout.url;
  } catch {
    return false;
  }
}

export async function refundTributePurchase(purchaseId: number, key: string) {
  const response = await fetch(`https://tribute.tg/api/v1/products/purchases/${purchaseId}/cancel`, {
    method: "POST",
    headers: { "Api-Key": key, Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return false;
  const data = await response.json() as { success?: boolean; purchaseId?: number };
  return data.success === true && data.purchaseId === purchaseId;
}
