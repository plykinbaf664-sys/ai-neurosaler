import "server-only";
import type { sendTextMessage } from "@/lib/telegram";
import { isLibraryEnabled } from "@/lib/library/config";

export function mainMenuButton(callback: string) {
  return { text: "🏠 Главное меню", callback_data: callback };
}

export function withMainMenu(markup?: Parameters<typeof sendTextMessage>[2]) {
  const rows = markup?.inline_keyboard ?? [];
  if (rows.some((row) => row.some((button) => ["nav:menu", "nav:marketing", "ai:map"].includes(button.callback_data ?? "")))) return markup!;
  return { ...markup, inline_keyboard: [...rows, [mainMenuButton(isLibraryEnabled() ? "nav:menu" : "/start")]] };
}
