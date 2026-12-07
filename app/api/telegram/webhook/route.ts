import { withMainMenu } from "@/lib/telegram-navigation";
import {
  createLead,
  createLeadMaterial,
  getActiveExpertFaq,
  getActiveExpertObjections,
  getActiveExpertOffers,
  getActiveExpertProfile,
  getLeadByTelegramUserId,
  getLeadMaterialsCount,
  getRecentMessagesByLeadId,
  getRuntimeSettings,
  insertMessage,
  recordUserActivity,
  updateLeadMaterialById,
  updateLeadById,
  type ExpertFaqRow,
  type ExpertObjectionRow,
  type ExpertOfferRow,
  type ExpertProfileRow,
  type LeadRow,
  type MessageRow,
} from "@/lib/storage";
import { handleTelegramAdminMessage } from "@/lib/telegram-admin";
import { handleAiMapTelegram } from "@/lib/neiroclozer/ai-map-telegram";
import { CONTENT_OS_BACK, CONTENT_OS_BUTTON, handleContentOsTelegram } from "@/lib/neiroclozer/content-os-telegram";
import { sendWelcomeVideo } from "@/lib/neiroclozer/visuals";
import { handleThreadsAgentOffer, handleThreadsPaymentCommand, handleThreadsPaymentUpdate } from "@/lib/neiroclozer/threads-agent-stars";
import { handleLibraryContextMessage, handleLibraryTelegramAction } from "@/lib/library/telegram";
import { isLibraryEnabled } from "@/lib/library/config";
import { BALL_SPIN_ACTION } from "@/lib/prediction-ball";
import { trackUserEvent } from "@/lib/tracking/events";
import { buildNeiroPrompt } from "@/lib/neiroclozer/prompt-builder";
import { generateNeiroReply, summarizeAiFailure } from "@/lib/neiroclozer/generate-reply";
import { beginAuditRequest, handleAuditMessage } from "@/lib/neiroclozer/audit";
import { getCalendarLink, getPublicBaseUrl } from "@/lib/public-links";
import {
  AUDIT_DECLINE_TEXT,
  AUDIT_EXPLANATION_TEXT,
  MATERIAL_LIMIT_TEXT,
  MATERIALS_REQUEST_TEXT,
  MAX_MATERIALS_PER_LEAD,
  MAX_PDF_BYTES,
  NO_MATERIALS_TEXT,
  PDF_TEXT_EXTRACTION_FAILED_TEXT,
  PDF_TOO_LARGE_TEXT,
  POST_QUIZ_STAGES,
  POST_QUIZ_FOLLOWUP_LIMIT_TEXT,
  buildMaterialAnalysis,
  extractPdfTextFromArrayBuffer,
  extractTextMaterial,
  extractUrlMaterial,
  isPostQuizStage,
} from "@/lib/neiroclozer/materials-analysis";
import {
  buildMarketingRoiQuizVerdict,
  getMarketingRoiQuizKeyboard,
  getMarketingRoiQuizQuestion,
  getNextMarketingRoiQuizStage,
  isMarketingRoiQuizStage,
  MARKETING_ROI_QUIZ_STAGES,
  parseMarketingRoiQuizAnswer,
  type MarketingRoiQuizAnswerKey,
} from "@/lib/neiroclozer/marketing-roi-quiz";
import { detectPostQuizIntent, shouldClarifyBareUrl } from "@/lib/neiroclozer/post-quiz-intent";
import {
  answerCallbackQuery,
  captureAdminMedia,
  getTelegramFileDownloadUrl,
  parseTelegramPrivateTextMessage,
  sendTextMessage,
  sendTextMessages,
  verifyTelegramWebhookSecret,
} from "@/lib/telegram";

export const runtime = "nodejs";

function buildGiftText(giftMessage: string, giftUrl: string) {
  return `${giftMessage}\n\n${giftUrl}`;
}

const GIFT_FOLLOWUP_DELAY_MS = 15 * 60 * 1000;
const BARE_URL_CLARIFICATION_TEXT =
  "Ссылку получил. Что хочешь с ней сделать — посмотреть, разобрать или использовать как контекст?";
function isStartCommand(text: string) {
  return /^\/start(?:@[a-z0-9_]+)?$/i.test(text.trim());
}

function buildTrackedGiftUrl(request: Request, leadId: string, giftUrl: string) {
  const trackedUrl = new URL(`${getPublicBaseUrl(request)}/api/gift/${leadId}`);
  trackedUrl.searchParams.set("redirect", giftUrl);
  return trackedUrl.toString();
}

function buildAuditBookingText() {
  const calendarLink = getCalendarLink();

  return [
    `Отлично. Вот ссылка на запись: ${calendarLink}`,
    "",
    "Если удобнее не самому, Александр подхватит и свяжется лично.",
  ].join("\n");
}

function buildAuditBookingMarkup() {
  const calendarLink = getCalendarLink();

  return {
    inline_keyboard: [
      [
        {
          text: "Записаться",
          url: calendarLink,
        },
      ],
    ],
  };
}

function withContentOsButton(markup?: Parameters<typeof sendTextMessage>[2]) {
  return {
    ...markup,
    inline_keyboard: [...(markup?.inline_keyboard ?? []), [CONTENT_OS_BUTTON]],
  };
}

function withEntryNavigation(markup?: Parameters<typeof sendTextMessage>[2]) {
  return withMainMenu(isLibraryEnabled() ? markup : withContentOsButton(markup));
}

async function showLegacyContentOsMenu(chatId: number, lead: LeadRow | null) {
  const stage = lead?.current_stage ?? "";
  const question = getMarketingRoiQuizQuestion(stage);
  if (question) {
    await sendTextMessage(chatId, question.text, withContentOsButton(getMarketingRoiQuizKeyboard(stage)));
    return;
  }

  const entryKeyboard = lead ? undefined : { inline_keyboard: [[{ text: "Начать", callback_data: "/start" }]] };
  await sendTextMessage(
    chatId,
    lead ? "Главное меню\n\nМожешь продолжить разговор здесь." : "Главное меню",
    withContentOsButton(entryKeyboard),
  );
}

async function sendMarketingRoiQuizQuestion(chatId: number, leadId: string, expertProfileId: string, stage: string) {
  const question = getMarketingRoiQuizQuestion(stage);

  if (!question) {
    return null;
  }

  const result = await sendTextMessage(chatId, question.text, withEntryNavigation(getMarketingRoiQuizKeyboard(stage)));
  await insertMessage({
    leadId,
    expertProfileId,
    direction: "outgoing",
    channel: "telegram",
    telegramMessageId: result.telegramMessageId,
    text: question.text,
    messageType: "qual_question",
  });

  return result;
}

function extractRecentMarketingRoiQuizAnswers(messages: { direction: string; text: string; created_at: string }[]) {
  return [...messages]
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .filter((message) => message.direction === "incoming")
    .map((message) => parseMarketingRoiQuizAnswer(message.text))
    .filter((answer): answer is MarketingRoiQuizAnswerKey => Boolean(answer))
    .slice(-3);
}

async function sendAndStoreAiReply(chatId: number, leadId: string, expertProfileId: string, text: string) {
  const results = await sendTextMessages(chatId, text, withMainMenu());

  for (const result of results) {
    await insertMessage({
      leadId,
      expertProfileId,
      direction: "outgoing",
      channel: "telegram",
      telegramMessageId: result.telegramMessageId,
      text: result.text,
      messageType: "ai_reply",
    });
  }

  return results[0] ?? null;
}

async function sendAndStorePlainText(chatId: number, leadId: string, expertProfileId: string, text: string) {
  const results = await sendTextMessages(chatId, text, withMainMenu());

  for (const result of results) {
    await insertMessage({
      leadId,
      expertProfileId,
      direction: "outgoing",
      channel: "telegram",
      telegramMessageId: result.telegramMessageId,
      text: result.text,
      messageType: "ai_reply",
    });
  }

  return results[0] ?? null;
}

async function sendAndStorePlainTextWithMarkup(
  chatId: number,
  leadId: string,
  expertProfileId: string,
  text: string,
  replyMarkup: Parameters<typeof sendTextMessage>[2],
) {
  const results = await sendTextMessages(chatId, text, withMainMenu(replyMarkup));

  for (const result of results) {
    await insertMessage({
      leadId,
      expertProfileId,
      direction: "outgoing",
      channel: "telegram",
      telegramMessageId: result.telegramMessageId,
      text: result.text,
      messageType: "ai_reply",
    });
  }

  return results[0] ?? null;
}

async function sendAndStoreKnowledgeReply(params: {
  chatId: number;
  lead: LeadRow;
  expertProfile: ExpertProfileRow;
  offers: ExpertOfferRow[];
  faq: ExpertFaqRow[];
  objections: ExpertObjectionRow[];
  messages: MessageRow[];
  replyMarkup?: Parameters<typeof sendTextMessage>[2];
  context?: string;
  preserveStage?: boolean;
}) {
  const prompt = buildNeiroPrompt({
    expert: params.expertProfile,
    offers: params.offers,
    faq: params.faq,
    objections: params.objections,
    lead: params.lead,
    messages: params.messages,
  });

  let reply: string;
  try {
    reply = await generateNeiroReply([prompt, params.context].filter(Boolean).join("\n"));
  } catch (error) {
    console.error("AI dialogue unavailable:", summarizeAiFailure(error));
    reply = "Сейчас не получилось подготовить ответ. Попробуй написать чуть позже. Библиотека через /start и запись по слову «аудит» доступны.";
  }
  const results = await sendTextMessages(params.chatId, reply, withMainMenu(params.replyMarkup));

  for (const result of results) {
    await insertMessage({
      leadId: params.lead.id,
      expertProfileId: params.expertProfile.id,
      direction: "outgoing",
      channel: "telegram",
      telegramMessageId: result.telegramMessageId,
      text: result.text,
      messageType: "ai_reply",
    });
  }

  if (!params.preserveStage && reply.includes(getCalendarLink()) && !/(booked|confirmed)/.test(params.lead.current_stage)) {
    await updateLeadById(params.lead.id, {
      currentStage: "handoff",
      status: "needs_manual_followup",
    });
  }

  return results[0] ?? null;
}

function countIncomingMessages(messages: { direction: string }[]) {
  return messages.filter((message) => message.direction === "incoming").length;
}

function hasAnyKeyword(text: string, keywords: string[]) {
  return keywords.some((keyword) => text.includes(keyword));
}

function isKnowledgeQuestion(text: string) {
  const normalized = text.toLowerCase();

  return hasAnyKeyword(normalized, [
    "продукт",
    "продукты",
    "оффер",
    "офферы",
    "услуг",
    "цена",
    "стоим",
    "формат",
    "как работает",
    "материал",
    "аудит",
    "нейроаудит",
    "запис",
    "календар",
    "ссылк",
    "что входит",
    "что есть",
    "что за",
  ]);
}

function detectMatchedOffer(text: string) {
  if (
    hasAnyKeyword(text, [
      "сделайте под ключ",
      "соберите мне",
      "хочу готовую систему",
      "нужно внедрение",
    ])
  ) {
    return "done_for_you";
  }

  if (
    hasAnyKeyword(text, [
      "нужна консультация",
      "нужен совет",
      "хочу понять направление",
    ])
  ) {
    return "consulting";
  }

  if (
    hasAnyKeyword(text, [
      "хочу понять",
      "не понимаю, что делать",
      "нужен разбор",
      "хочу разобраться",
    ])
  ) {
    return "diagnostic";
  }

  return null;
}

function needsManualFollowup(text: string) {
  return hasAnyKeyword(text, [
    "созвон",
    "ручной разбор",
    "обсудить внедрение",
    "готов обсуждать внедрение",
    "как начать работу",
    "начать работу лично",
  ]);
}

function isShortPositiveReply(text: string) {
  const normalized = text.trim().toLowerCase();
  return [
    "да",
    "ага",
    "ок",
    "окей",
    "хорошо",
    "давайте",
    "подходит",
    "готов",
    "согласен",
    "согласна",
  ].includes(normalized);
}

function hasBookedSignal(text: string) {
  return hasAnyKeyword(text, [
    "записался",
    "записалась",
    "забронировал",
    "забронировала",
    "выбрал слот",
    "выбрала слот",
    "назначил созвон",
    "назначила созвон",
    "взял слот",
    "взяла слот",
  ]);
}

function isBookingLinkRequest(text: string) {
  return hasAnyKeyword(text.toLowerCase(), [
    "запись",
    "записаться",
    "календар",
    "календарь",
    "созвон",
    "слот",
    "слоты",
    "куда записаться",
    "как записаться",
    "бронь",
    "брони",
  ]);
}

function detectWarmthLevel(text: string, matchedOffer: string | null, manualFollowup: boolean) {
  if (
    manualFollowup ||
    hasAnyKeyword(text, [
      "стоимость",
      "цена",
      "сколько стоит",
      "сроки",
      "как начать",
      "подключение",
      "внедрение",
    ])
  ) {
    return "hot";
  }

  if (
    matchedOffer ||
    text.length > 40 ||
    hasAnyKeyword(text, [
      "формат",
      "процесс",
      "как это работает",
      "моя ситуация",
      "у меня",
    ])
  ) {
    return "warm";
  }

  return "cold";
}

function detectLeadStatus(isNewLead: boolean, matchedOffer: string | null, warmthLevel: string, manualFollowup: boolean) {
  if (manualFollowup) {
    return "needs_manual_followup";
  }

  if (matchedOffer && warmthLevel !== "cold") {
    return "qualified";
  }

  if (isNewLead) {
    return "new";
  }

  return "active";
}

function detectFinalMatchedOffer(
  detectedMatchedOffer: string | null,
  existingMatchedOffer: string | null | undefined,
  hasBooked: boolean,
) {
  if (detectedMatchedOffer) {
    return detectedMatchedOffer;
  }

  if (existingMatchedOffer) {
    return existingMatchedOffer;
  }

  if (hasBooked) {
    return "diagnostic";
  }

  return null;
}

function detectCurrentStage(
  matchedOffer: string | null,
  manualFollowup: boolean,
  hasBooked: boolean,
  hasPositiveReply: boolean,
  existingStage: string | null | undefined,
) {
  if (hasBooked) {
    if (manualFollowup) {
      return "expert_call_booked";
    }

    if (matchedOffer === "consulting") {
      return "consulting_booked";
    }

    if (matchedOffer === "done_for_you") {
      return "done_for_you_booked";
    }

    return "diagnostic_booked";
  }

  if (hasPositiveReply && existingStage === "awaiting_expert_call") {
    return "expert_call_confirmed";
  }

  if (manualFollowup) {
    return "awaiting_expert_call";
  }

  if (matchedOffer === "done_for_you") {
    return "qualified_done_for_you";
  }

  if (matchedOffer === "consulting") {
    return "qualified_consulting";
  }

  if (matchedOffer === "diagnostic") {
    return "qualified_diagnostic";
  }

  return existingStage || "qualification_in_progress";
}

type IncomingTelegramMessage = NonNullable<ReturnType<typeof parseTelegramPrivateTextMessage>>;

async function saveFailedPdfMaterial(leadId: string, incomingMessage: IncomingTelegramMessage) {
  await createLeadMaterial({
    leadId,
    materialType: "pdf",
    telegramFileId: incomingMessage.document?.fileId ?? null,
    fileName: incomingMessage.document?.fileName ?? null,
    status: "failed",
  });
}

async function handlePostQuizMaterialsFlow(
  incomingMessage: IncomingTelegramMessage,
  lead: LeadRow,
  expertProfile: ExpertProfileRow,
  offers: ExpertOfferRow[],
  faq: ExpertFaqRow[],
  objections: ExpertObjectionRow[],
  messages: MessageRow[],
  intent: ReturnType<typeof detectPostQuizIntent>,
  recentIncomingCount: number,
) {
  const currentStage = lead.current_stage;
  const bookingText = buildAuditBookingText();
  const bookingMarkup = buildAuditBookingMarkup();

  if (intent === "audit_agree" && !lead.audit_request) {
    await beginAuditRequest(incomingMessage, lead);
    return;
  }

  if (isBookingLinkRequest(incomingMessage.text)) {
    await sendAndStorePlainTextWithMarkup(
      incomingMessage.telegramChatId,
      lead.id,
      expertProfile.id,
      bookingText,
      bookingMarkup,
    );

    if (currentStage !== POST_QUIZ_STAGES.handoff) {
      await updateLeadById(lead.id, {
        status: "needs_manual_followup",
        currentStage: POST_QUIZ_STAGES.handoff,
        matchedOffer: "diagnostic",
        warmthLevel: "hot",
      });
    }

    return;
  }

  if (
    (intent !== "material_provided" && isKnowledgeQuestion(incomingMessage.text)) ||
    intent === "user_question"
  ) {
    await sendAndStoreKnowledgeReply({
      chatId: incomingMessage.telegramChatId,
      lead,
      expertProfile,
      offers,
      faq,
      objections,
      messages,
    });
    return;
  }

  if (currentStage === POST_QUIZ_STAGES.handoff) {
    await sendAndStoreKnowledgeReply({
      chatId: incomingMessage.telegramChatId,
      lead,
      expertProfile,
      offers,
      faq,
      objections,
      messages,
    });
    return;
  }

  if (currentStage === POST_QUIZ_STAGES.materialsRequested) {
    if (intent === "material_provided") {
      const materialsCount = await getLeadMaterialsCount(lead.id);

      if (materialsCount >= MAX_MATERIALS_PER_LEAD) {
        await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, MATERIAL_LIMIT_TEXT);
        await updateLeadById(lead.id, {
          currentStage: POST_QUIZ_STAGES.auditOffered,
          matchedOffer: "diagnostic",
          warmthLevel: "warm",
        });
        return;
      }

      const hasDocument = Boolean(incomingMessage.document);
      let material =
        !hasDocument && ((await extractUrlMaterial(incomingMessage.text)) ?? extractTextMaterial(incomingMessage.text));

      if (hasDocument) {
        if (incomingMessage.document?.mimeType !== "application/pdf") {
          await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, NO_MATERIALS_TEXT);
          await updateLeadById(lead.id, {
            currentStage: POST_QUIZ_STAGES.auditOffered,
            matchedOffer: "diagnostic",
            warmthLevel: "warm",
          });
          return;
        }

        if (incomingMessage.document.fileSize && incomingMessage.document.fileSize > MAX_PDF_BYTES) {
          await saveFailedPdfMaterial(lead.id, incomingMessage);
          await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, PDF_TOO_LARGE_TEXT);
          return;
        }

        const downloadUrl = await getTelegramFileDownloadUrl(incomingMessage.document.fileId);
        const response = await fetch(downloadUrl);

        if (!response.ok) {
          throw new Error(`Telegram file download failed with status ${response.status}.`);
        }

        const arrayBuffer = await response.arrayBuffer();

        if (arrayBuffer.byteLength > MAX_PDF_BYTES) {
          await saveFailedPdfMaterial(lead.id, incomingMessage);
          await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, PDF_TOO_LARGE_TEXT);
          return;
        }

        const rawText = await extractPdfTextFromArrayBuffer(arrayBuffer);

        if (!rawText) {
          await saveFailedPdfMaterial(lead.id, incomingMessage);
          await sendAndStorePlainText(
            incomingMessage.telegramChatId,
            lead.id,
            expertProfile.id,
            PDF_TEXT_EXTRACTION_FAILED_TEXT,
          );
          return;
        }

        material = {
          materialType: "pdf" as const,
          sourceUrl: null,
          rawText,
          telegramFileId: incomingMessage.document.fileId,
          fileName: incomingMessage.document.fileName,
        };
      }

      if (!material) {
        await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, NO_MATERIALS_TEXT);
        await updateLeadById(lead.id, {
          currentStage: POST_QUIZ_STAGES.auditOffered,
          matchedOffer: "diagnostic",
          warmthLevel: "warm",
        });
        return;
      }

      const savedMaterial = await createLeadMaterial({
        leadId: lead.id,
        materialType: material.materialType,
        sourceUrl: material.sourceUrl ?? null,
        telegramFileId: material.telegramFileId ?? null,
        fileName: material.fileName ?? null,
        rawText: material.rawText,
        status: "received",
      });

      await updateLeadById(lead.id, {
        currentStage: POST_QUIZ_STAGES.materialsReceived,
        matchedOffer: "diagnostic",
        warmthLevel: "warm",
      });

      let analysis: string;
      try {
        analysis = await buildMaterialAnalysis({ lead, materialText: material.rawText, materialType: material.materialType });
      } catch (error) {
        console.error("Material analysis unavailable:", summarizeAiFailure(error));
        await updateLeadMaterialById(savedMaterial.id, { status: "failed" });
        await updateLeadById(lead.id, { currentStage: POST_QUIZ_STAGES.auditOffered });
        await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id,
          "Материал сохранён, но сейчас не получилось подготовить разбор. Можно обсудить задачу с Александром: напиши «аудит», и я помогу с записью.");
        return;
      }

      await updateLeadMaterialById(savedMaterial.id, {
        analysis,
        status: "analyzed",
      });

      await sendAndStoreAiReply(incomingMessage.telegramChatId, lead.id, expertProfile.id, analysis);
      await updateLeadById(lead.id, {
        status: "qualified",
        currentStage: POST_QUIZ_STAGES.auditOffered,
        matchedOffer: "diagnostic",
        warmthLevel: "warm",
      });
      return;
    }

    if (intent === "no_materials") {
      await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, NO_MATERIALS_TEXT);
      await updateLeadById(lead.id, {
        currentStage: POST_QUIZ_STAGES.auditOffered,
        matchedOffer: "diagnostic",
        warmthLevel: "warm",
      });
      return;
    }

    if (intent === "audit_agree") {
      await sendAndStorePlainTextWithMarkup(
        incomingMessage.telegramChatId,
        lead.id,
        expertProfile.id,
        bookingText,
        bookingMarkup,
      );
      await updateLeadById(lead.id, {
        status: "needs_manual_followup",
        currentStage: POST_QUIZ_STAGES.handoff,
        matchedOffer: "diagnostic",
        warmthLevel: "hot",
      });
      return;
    }

    await sendAndStoreKnowledgeReply({ chatId: incomingMessage.telegramChatId, lead, expertProfile, offers, faq, objections, messages });
    return;
  }

  if (currentStage === POST_QUIZ_STAGES.auditOffered) {
    if (intent === "audit_agree") {
      await sendAndStorePlainTextWithMarkup(
        incomingMessage.telegramChatId,
        lead.id,
        expertProfile.id,
        bookingText,
        bookingMarkup,
      );
      await updateLeadById(lead.id, {
        status: "needs_manual_followup",
        currentStage: POST_QUIZ_STAGES.handoff,
        matchedOffer: "diagnostic",
        warmthLevel: "hot",
      });
      return;
    }

    if (intent === "audit_decline") {
      await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, AUDIT_DECLINE_TEXT);
      return;
    }

    if (intent === "material_provided") {
      if (recentIncomingCount >= 12) {
        await sendAndStorePlainText(
          incomingMessage.telegramChatId,
          lead.id,
          expertProfile.id,
          POST_QUIZ_FOLLOWUP_LIMIT_TEXT,
        );
        return;
      }

      const materialsCount = await getLeadMaterialsCount(lead.id);

      if (materialsCount >= MAX_MATERIALS_PER_LEAD) {
        await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, MATERIAL_LIMIT_TEXT);
        return;
      }

      const hasDocument = Boolean(incomingMessage.document);
      let material =
        !hasDocument && ((await extractUrlMaterial(incomingMessage.text)) ?? extractTextMaterial(incomingMessage.text));

      if (hasDocument) {
        if (incomingMessage.document?.mimeType !== "application/pdf") {
          await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, AUDIT_EXPLANATION_TEXT);
          return;
        }

        if (incomingMessage.document.fileSize && incomingMessage.document.fileSize > MAX_PDF_BYTES) {
          await saveFailedPdfMaterial(lead.id, incomingMessage);
          await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, PDF_TOO_LARGE_TEXT);
          return;
        }

        const downloadUrl = await getTelegramFileDownloadUrl(incomingMessage.document.fileId);
        const response = await fetch(downloadUrl);

        if (!response.ok) {
          throw new Error(`Telegram file download failed with status ${response.status}.`);
        }

        const arrayBuffer = await response.arrayBuffer();

        if (arrayBuffer.byteLength > MAX_PDF_BYTES) {
          await saveFailedPdfMaterial(lead.id, incomingMessage);
          await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, PDF_TOO_LARGE_TEXT);
          return;
        }

        const rawText = await extractPdfTextFromArrayBuffer(arrayBuffer);

        if (!rawText) {
          await saveFailedPdfMaterial(lead.id, incomingMessage);
          await sendAndStorePlainText(
            incomingMessage.telegramChatId,
            lead.id,
            expertProfile.id,
            PDF_TEXT_EXTRACTION_FAILED_TEXT,
          );
          return;
        }

        material = {
          materialType: "pdf" as const,
          sourceUrl: null,
          rawText,
          telegramFileId: incomingMessage.document.fileId,
          fileName: incomingMessage.document.fileName,
        };
      }

      if (!material) {
        await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id, AUDIT_EXPLANATION_TEXT);
        return;
      }

      const savedMaterial = await createLeadMaterial({
        leadId: lead.id,
        materialType: material.materialType,
        sourceUrl: material.sourceUrl ?? null,
        telegramFileId: material.telegramFileId ?? null,
        fileName: material.fileName ?? null,
        rawText: material.rawText,
        status: "received",
      });

      await updateLeadById(lead.id, {
        currentStage: POST_QUIZ_STAGES.materialsReceived,
        matchedOffer: "diagnostic",
        warmthLevel: "warm",
      });

      let analysis: string;
      try {
        analysis = await buildMaterialAnalysis({ lead, materialText: material.rawText, materialType: material.materialType });
      } catch (error) {
        console.error("Material analysis unavailable:", summarizeAiFailure(error));
        await updateLeadMaterialById(savedMaterial.id, { status: "failed" });
        await updateLeadById(lead.id, { currentStage: POST_QUIZ_STAGES.auditOffered });
        await sendAndStorePlainText(incomingMessage.telegramChatId, lead.id, expertProfile.id,
          "Материал сохранён, но сейчас не получилось подготовить разбор. Можно обсудить задачу с Александром: напиши «аудит», и я помогу с записью.");
        return;
      }

      await updateLeadMaterialById(savedMaterial.id, {
        analysis,
        status: "analyzed",
      });

      await sendAndStoreAiReply(incomingMessage.telegramChatId, lead.id, expertProfile.id, analysis);
      await updateLeadById(lead.id, {
        status: "qualified",
        currentStage: POST_QUIZ_STAGES.auditOffered,
        matchedOffer: "diagnostic",
        warmthLevel: "warm",
      });
      return;
    }

    await sendAndStoreKnowledgeReply({ chatId: incomingMessage.telegramChatId, lead, expertProfile, offers, faq, objections, messages });
  }
}

export async function POST(request: Request) {
  try {
    const isSecretValid = await verifyTelegramWebhookSecret(request);

    if (!isSecretValid) {
      return Response.json({ ok: false, error: "Invalid Telegram webhook secret." }, { status: 401 });
    }

    const update = (await request.json()) as Parameters<typeof parseTelegramPrivateTextMessage>[0];

    if (await handleThreadsPaymentUpdate(update)) {
      return Response.json({ ok: true, payment: true });
    }

    const incomingMessage = parseTelegramPrivateTextMessage(update);

    if (!incomingMessage) {
      return Response.json({ ok: true, ignored: true });
    }

    if (incomingMessage.callbackQueryId && incomingMessage.text !== BALL_SPIN_ACTION) {
      answerCallbackQuery(incomingMessage.callbackQueryId).catch((error) => {
        const message = error instanceof Error ? error.message : "Unknown callback answer error.";
        console.error("Telegram callback answer error:", message);
      });
    }

    if (await handleThreadsPaymentCommand(incomingMessage)) {
      return Response.json({ ok: true, paymentCommand: true });
    }
    if (await handleContentOsTelegram(incomingMessage)) {
      return Response.json({ ok: true, contentOs: true });
    }
    const backFromContentOs = incomingMessage.callbackQueryId && incomingMessage.text === CONTENT_OS_BACK;
    if (!backFromContentOs && await handleTelegramAdminMessage(incomingMessage)) {
      return Response.json({ ok: true, admin: true });
    }
    if (await captureAdminMedia(incomingMessage)) return Response.json({ ok: true, adminMedia: true });
    if (incomingMessage.videoNoteFileId || incomingMessage.photoFileId) return Response.json({ ok: true, ignored: true });

    const expertProfile = await getActiveExpertProfile();

    if (!expertProfile) {
      return Response.json({ ok: false, error: "Active expert_profile not found." }, { status: 500 });
    }

    let existingLead = await getLeadByTelegramUserId(incomingMessage.telegramUserId);
    if (backFromContentOs && !isLibraryEnabled()) {
      await showLegacyContentOsMenu(incomingMessage.telegramChatId, existingLead);
      return Response.json({ ok: true, contentOsMenu: true });
    }
    if (await handleThreadsAgentOffer(incomingMessage, existingLead?.id)) {
      return Response.json({ ok: true, threadsAgent: true });
    }
    if (await handleAiMapTelegram(incomingMessage, expertProfile, existingLead)) {
      return Response.json({ ok: true, aiMap: true });
    }
    const auditLead = await handleAuditMessage(incomingMessage, expertProfile, existingLead);
    if (auditLead) {
      await recordUserActivity(auditLead.id);
      return Response.json({ ok: true, audit: true });
    }
    const libraryAction = await handleLibraryTelegramAction({
      message: incomingMessage,
      expertProfile,
      existingLead,
      publicBaseUrl: getPublicBaseUrl(request),
    });

    if (libraryAction.handled) {
      return Response.json({ ok: true, library: true });
    }

    existingLead = libraryAction.lead ?? existingLead;
    const marketingFlowActive =
      isMarketingRoiQuizStage(existingLead?.current_stage) || isPostQuizStage(existingLead?.current_stage);
    const clarifyBareUrl = Boolean(
      existingLead &&
        !isMarketingRoiQuizStage(existingLead.current_stage) &&
        existingLead.current_stage !== POST_QUIZ_STAGES.materialsRequested &&
        shouldClarifyBareUrl(incomingMessage.text),
    );
    if (
      !clarifyBareUrl &&
      await handleLibraryContextMessage({
        message: incomingMessage,
        expertProfile,
        existingLead,
        marketingFlowActive,
      })
    ) {
      return Response.json({ ok: true, libraryContext: true });
    }

    const isNewLead = !existingLead;
    const entryFlowMode = libraryAction.startMarketing ? "quiz" : (await getRuntimeSettings()).entryFlowMode;
    const shouldRestartQuiz = Boolean(
      existingLead &&
        entryFlowMode === "quiz" &&
        (isStartCommand(incomingMessage.text) || libraryAction.startMarketing),
    );
    const isExistingQuizStage = !shouldRestartQuiz && isMarketingRoiQuizStage(existingLead?.current_stage);
    const isExistingPostQuizStage = !shouldRestartQuiz && isPostQuizStage(existingLead?.current_stage);
    const normalizedUserText = incomingMessage.text.toLowerCase();
    const hasBooked = hasBookedSignal(normalizedUserText);
    const hasPositiveReply = isShortPositiveReply(normalizedUserText);
    const matchedOffer = shouldRestartQuiz
      ? null
      : isExistingQuizStage || isExistingPostQuizStage
      ? existingLead?.matched_offer ?? null
      : detectFinalMatchedOffer(detectMatchedOffer(normalizedUserText), existingLead?.matched_offer, hasBooked);
    const manualFollowup = needsManualFollowup(normalizedUserText);
    const warmthLevel = detectWarmthLevel(normalizedUserText, matchedOffer, manualFollowup);
    const leadStatus = shouldRestartQuiz
      ? "active"
      : isExistingQuizStage || isExistingPostQuizStage
      ? existingLead?.status ?? "active"
      : hasBooked || (hasPositiveReply && (matchedOffer === "diagnostic" || manualFollowup))
        ? "qualified"
        : detectLeadStatus(isNewLead, matchedOffer, warmthLevel, manualFollowup);
    const currentStage =
      (isNewLead && entryFlowMode === "quiz") || shouldRestartQuiz
        ? MARKETING_ROI_QUIZ_STAGES.question1
        : isExistingQuizStage || isExistingPostQuizStage
          ? existingLead?.current_stage ?? MARKETING_ROI_QUIZ_STAGES.question1
          : detectCurrentStage(
              matchedOffer,
              manualFollowup,
              hasBooked,
              hasPositiveReply,
              existingLead?.current_stage,
            );
    const lead =
      existingLead ??
      (await createLead({
        expertProfileId: expertProfile.id,
        telegramUserId: incomingMessage.telegramUserId,
        telegramChatId: incomingMessage.telegramChatId,
        telegramUsername: incomingMessage.telegramUsername,
        firstName: incomingMessage.firstName,
        lastName: incomingMessage.lastName,
        source: "telegram",
        status: leadStatus,
        currentStage,
        matchedOffer,
        lastUserMessage: incomingMessage.text,
        warmthLevel,
        giftLinkClickedAt: null,
        giftFollowupDueAt:
          entryFlowMode === "gift" ? new Date(Date.now() + GIFT_FOLLOWUP_DELAY_MS).toISOString() : null,
        giftFollowupSentAt: null,
      }));

    const updatedLead =
      (await updateLeadById(lead.id, {
        expertProfileId: expertProfile.id,
        telegramChatId: incomingMessage.telegramChatId,
        telegramUsername: incomingMessage.telegramUsername,
        firstName: incomingMessage.firstName,
        lastName: incomingMessage.lastName,
        source: "telegram",
        status: leadStatus,
        currentStage,
        matchedOffer,
        lastUserMessage: incomingMessage.text,
        warmthLevel,
      })) ?? lead;

    await recordUserActivity(lead.id);

    await insertMessage({
      leadId: lead.id,
      expertProfileId: expertProfile.id,
      direction: "incoming",
      channel: "telegram",
      telegramMessageId: incomingMessage.telegramMessageId,
      text: incomingMessage.text,
      messageType: "user",
    });

    if (clarifyBareUrl) {
      await sendAndStorePlainText(
        incomingMessage.telegramChatId,
        lead.id,
        expertProfile.id,
        BARE_URL_CLARIFICATION_TEXT,
      );
      return Response.json({ ok: true, urlClarification: true });
    }

    if (isNewLead || shouldRestartQuiz) {
      if (isStartCommand(incomingMessage.text)) await sendWelcomeVideo(incomingMessage.telegramChatId, lead.id);
      const welcomeResult = await sendTextMessage(incomingMessage.telegramChatId, expertProfile.welcome_message);
      await insertMessage({
        leadId: lead.id,
        expertProfileId: expertProfile.id,
        direction: "outgoing",
        channel: "telegram",
        telegramMessageId: welcomeResult.telegramMessageId,
        text: expertProfile.welcome_message,
        messageType: "welcome",
      });

      if (entryFlowMode === "quiz") {
        await sendMarketingRoiQuizQuestion(
          incomingMessage.telegramChatId,
          lead.id,
          expertProfile.id,
          MARKETING_ROI_QUIZ_STAGES.question1,
        );

        await updateLeadById(lead.id, {
          currentStage: MARKETING_ROI_QUIZ_STAGES.question1,
        });

        return Response.json({ ok: true });
      }

      const trackedGiftUrl = buildTrackedGiftUrl(request, lead.id, expertProfile.gift_url);
      const giftText = buildGiftText(expertProfile.gift_message, trackedGiftUrl);
      const giftResult = await sendTextMessage(incomingMessage.telegramChatId, giftText);
      await insertMessage({
        leadId: lead.id,
        expertProfileId: expertProfile.id,
        direction: "outgoing",
        channel: "telegram",
        telegramMessageId: giftResult.telegramMessageId,
        text: giftText,
        messageType: "gift",
      });

      await updateLeadById(lead.id, {
        currentStage: "gift_sent",
      });

      const questionResult = await sendTextMessage(
        incomingMessage.telegramChatId,
        expertProfile.first_qual_question,
        withEntryNavigation(),
      );
      await insertMessage({
        leadId: lead.id,
        expertProfileId: expertProfile.id,
        direction: "outgoing",
        channel: "telegram",
        telegramMessageId: questionResult.telegramMessageId,
        text: expertProfile.first_qual_question,
        messageType: "qual_question",
      });

      await updateLeadById(lead.id, {
        currentStage: "awaiting_qualification_reply",
      });
    } else if (isExistingQuizStage) {
      const answer = parseMarketingRoiQuizAnswer(incomingMessage.text);

      if (!answer) {
        const [offers, faq, objections, messages] = await Promise.all([
          getActiveExpertOffers(expertProfile.id), getActiveExpertFaq(expertProfile.id),
          getActiveExpertObjections(expertProfile.id), getRecentMessagesByLeadId(lead.id, 12),
        ]);
        await sendAndStoreKnowledgeReply({ chatId: incomingMessage.telegramChatId, lead: updatedLead,
          expertProfile, offers, faq, objections, messages,
          replyMarkup: isLibraryEnabled() ? getMarketingRoiQuizKeyboard(updatedLead.current_stage)
            : withContentOsButton(getMarketingRoiQuizKeyboard(updatedLead.current_stage)),
          preserveStage: true,
          context: `Current quiz question (keep pending, do not infer an answer): ${getMarketingRoiQuizQuestion(updatedLead.current_stage)?.text}. Reply to the user's actual message in Russian. The existing answer buttons allow returning to the quiz.`,
        });

        return Response.json({ ok: true });
      }

      const nextStage = getNextMarketingRoiQuizStage(updatedLead.current_stage);
      await trackUserEvent({
        userId: lead.id,
        eventName: "marketing_quiz_answered",
        metadata: { question: updatedLead.current_stage },
      });

      if (nextStage !== MARKETING_ROI_QUIZ_STAGES.completed) {
        await sendMarketingRoiQuizQuestion(incomingMessage.telegramChatId, lead.id, expertProfile.id, nextStage);
        await updateLeadById(lead.id, {
          currentStage: nextStage,
        });

        return Response.json({ ok: true });
      }

      const recentMessages = await getRecentMessagesByLeadId(lead.id, 12);
      const answerKeys = extractRecentMarketingRoiQuizAnswers(recentMessages);
      const verdictText = buildMarketingRoiQuizVerdict(answerKeys);
      const verdictResult = await sendTextMessage(incomingMessage.telegramChatId, verdictText);

      await insertMessage({
        leadId: lead.id,
        expertProfileId: expertProfile.id,
        direction: "outgoing",
        channel: "telegram",
        telegramMessageId: verdictResult.telegramMessageId,
        text: verdictText,
        messageType: "ai_reply",
      });

      const materialsRequestResult = await sendTextMessage(incomingMessage.telegramChatId, MATERIALS_REQUEST_TEXT, withMainMenu());

      await insertMessage({
        leadId: lead.id,
        expertProfileId: expertProfile.id,
        direction: "outgoing",
        channel: "telegram",
        telegramMessageId: materialsRequestResult.telegramMessageId,
        text: MATERIALS_REQUEST_TEXT,
        messageType: "qual_question",
      });

      await updateLeadById(lead.id, {
        status: "qualified",
        currentStage: POST_QUIZ_STAGES.materialsRequested,
        matchedOffer: "diagnostic",
        warmthLevel: "warm",
      });
      await trackUserEvent({ userId: lead.id, eventName: "marketing_quiz_completed" });
    } else if (isExistingPostQuizStage) {
      const [offers, faq, objections, recentMessages] = await Promise.all([
        getActiveExpertOffers(expertProfile.id),
        getActiveExpertFaq(expertProfile.id),
        getActiveExpertObjections(expertProfile.id),
        getRecentMessagesByLeadId(lead.id, 30),
      ]);
      const intent = detectPostQuizIntent({
        currentStage: updatedLead.current_stage,
        text: incomingMessage.text,
        hasDocument: Boolean(incomingMessage.document),
      });
      const recentIncomingCount = countIncomingMessages(recentMessages);

      await handlePostQuizMaterialsFlow(
        incomingMessage,
        updatedLead,
        expertProfile,
        offers,
        faq,
        objections,
        recentMessages,
        intent,
        recentIncomingCount,
      );
    } else {
      const [offers, faq, objections, messages] = await Promise.all([
        getActiveExpertOffers(expertProfile.id),
        getActiveExpertFaq(expertProfile.id),
        getActiveExpertObjections(expertProfile.id),
        getRecentMessagesByLeadId(lead.id, 12),
      ]);
      await sendAndStoreKnowledgeReply({
        chatId: incomingMessage.telegramChatId,
        lead: updatedLead,
        expertProfile,
        offers,
        faq,
        objections,
        messages,
        replyMarkup: !isLibraryEnabled() && isStartCommand(incomingMessage.text) ? withContentOsButton() : undefined,
      });
    }

    return Response.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown webhook error.";
    console.error("Telegram webhook error:", message);
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
}
