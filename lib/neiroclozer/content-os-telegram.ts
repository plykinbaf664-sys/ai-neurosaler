import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sendDocument, type TelegramPrivateTextMessage } from "@/lib/telegram";
import { mainMenuButton } from "@/lib/telegram-navigation";

const CONTENT_OS_OPEN = "content-os:open";
export const CONTENT_OS_BUTTON = { text: "📦 CONTENT OS PERSONAL 2.1", callback_data: CONTENT_OS_OPEN };
export const CONTENT_OS_BACK = "content-os:back";

const FILE_NAME = "CONTENT_OS_PERSONAL_v2.1.zip";
const CAPTION = [
  "Ваш персональный ИИ-отдел маркетинга.",
  "9 профессиональных модулей: от создания контента и дизайна до продающих офферов, стратегий и воронок.",
  "Настройте ассистента под себя и свой бизнес по готовой инструкции.",
  "👇 Забирайте CONTENT OS PERSONAL 2.1.",
].join("\n\n");

export async function handleContentOsTelegram(message: TelegramPrivateTextMessage) {
  const requested = message.callbackQueryId
    ? message.text === CONTENT_OS_OPEN
    : message.isPlainText && /^\/start(?:@[a-z0-9_]+)?\s+content_os$/i.test(message.text);
  if (!requested) return false;

  const bytes = await readFile(join(process.cwd(), FILE_NAME));
  await sendDocument(
    message.telegramChatId,
    new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
    FILE_NAME,
    CAPTION,
    8_000,
    { inline_keyboard: [[mainMenuButton(CONTENT_OS_BACK)]] },
  );
  return true;
}
