import { randomUUID } from "node:crypto";
import type { Broadcast, BroadcastRecipient, BroadcastStorage } from "@/lib/broadcast-types";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildAdminAnalytics, type AnalyticsPeriod } from "@/lib/admin-analytics";

import seedDatabase from "@/data/local-db.seed.json";
import type { MaterialGuidance, MaterialFeedback, AiMapState, VisualAsset } from "@/lib/storage/types";

type LeadRow = {
  id: string;
  expert_profile_id: string | null;
  telegram_user_id: number;
  telegram_chat_id: number;
  telegram_username: string | null;
  first_name: string | null;
  last_name: string | null;
  source: string;
  status: string;
  current_stage: string;
  matched_offer: string | null;
  last_user_message: string | null;
  audit_request?: string | null;
  audit_requested_at?: string | null;
  warmth_level: string;
  gift_link_clicked_at: string | null;
  gift_followup_due_at: string | null;
  gift_followup_sent_at: string | null;
  created_at: string;
  updated_at: string;
};

type ExpertProfileRow = {
  id: string;
  is_active: boolean;
  expert_name: string;
  brand_name: string | null;
  role_description: string | null;
  core_positioning: string | null;
  target_audience: string | null;
  communication_rules: string | null;
  do_not_say_rules: string | null;
  welcome_message: string;
  gift_message: string;
  gift_type: "link";
  gift_url: string;
  first_qual_question: string;
  created_at: string;
  updated_at: string;
};

type ExpertOfferRow = {
  id: string;
  expert_profile_id: string;
  title: string;
  description: string | null;
  price_text: string | null;
  cta_text: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

type ExpertFaqRow = {
  id: string;
  expert_profile_id: string;
  question: string;
  answer: string;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

type ExpertObjectionRow = {
  id: string;
  expert_profile_id: string;
  objection: string;
  response: string;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

type MessageRow = {
  id: string;
  lead_id: string;
  expert_profile_id: string | null;
  direction: "incoming" | "outgoing";
  channel: "telegram";
  telegram_message_id: number | null;
  text: string;
  message_type:
    | "user"
    | "welcome"
    | "gift"
    | "qual_question"
    | "gift_followup"
    | "library_followup"
    | "ai_reply";
  created_at: string;
};

type LeadMaterialRow = {
  id: string;
  lead_id: string | null;
  material_type: "pdf" | "url" | "text" | "unknown";
  source_url: string | null;
  telegram_file_id: string | null;
  file_name: string | null;
  raw_text: string | null;
  analysis: string | null;
  status: "received" | "analyzed" | "failed";
  created_at: string;
};

type LeadUpsertInput = {
  expertProfileId: string | null;
  telegramUserId: number;
  telegramChatId: number;
  telegramUsername: string | null;
  firstName: string | null;
  lastName: string | null;
  source: string;
  status: string;
  currentStage: string;
  matchedOffer: string | null;
  lastUserMessage: string | null;
  warmthLevel: string;
  auditRequest?: string | null;
  auditRequestedAt?: string | null;
  giftLinkClickedAt?: string | null;
  giftFollowupDueAt?: string | null;
  giftFollowupSentAt?: string | null;
};

type LeadMaterialInsertInput = {
  leadId: string;
  materialType: "pdf" | "url" | "text" | "unknown";
  sourceUrl?: string | null;
  telegramFileId?: string | null;
  fileName?: string | null;
  rawText?: string | null;
  analysis?: string | null;
  status?: "received" | "analyzed" | "failed";
};

type MessageInsertInput = {
  leadId: string;
  expertProfileId: string | null;
  direction: "incoming" | "outgoing";
  channel: "telegram";
  telegramMessageId: number | null;
  text: string;
  messageType:
    | "user"
    | "welcome"
    | "gift"
    | "qual_question"
    | "gift_followup"
    | "library_followup"
    | "ai_reply";
};

type RuntimeSettings = {
  entryFlowMode: "quiz" | "gift";
  giftFollowupsEnabled: boolean;
};

type LibraryMaterialRow = {
  id: string;
  slug: string;
  title: string;
  short_description: string;
  guidance?: MaterialGuidance | null;
  category: string;
  topic: string;
  url: string;
  position: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

type LibraryProgressStatus = "not_started" | "opened" | "completed";

type LibraryProgressRow = {
  id: string;
  user_id: string;
  material_id: string;
  status: LibraryProgressStatus;
  created_at: string;
  updated_at: string;
};

type UserEventName =
  | "broadcast_created" | "broadcast_sent"
  | "ai_map_started" | "ai_map_completed" | "ai_map_result_shown" | "ai_map_material_clicked"
  | "audit_cta_clicked" | "welcome_video_sent" | "generated_visual_sent" | "ai_map_followup_sent"
  | "audit_requested"
  | "audit_request_saved"
  | "calendar_link_sent"
  | "journey_updated"
  | "prediction_ball_opened"
  | "prediction_ball_spun"
  | "library_opened"
  | "marketing_selected"
  | "marketing_quiz_answered"
  | "marketing_quiz_completed"
  | "category_selected"
  | "material_opened"
  | "material_presented"
  | "material_completed"
  | "material_link_clicked"
  | "gift_link_clicked"
  | "next_material_clicked"
  | "library_returned"
  | "library_dialogue_message"
  | "library_followup_sent"
  | "reward_unlocked";

type UserEventRow = {
  id: string;
  user_id: string;
  event_name: UserEventName;
  material_id: string | null;
  category: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

type ConversationRoute = "marketing" | "life" | "business";

type UserLibraryProfileRow = {
  user_id: string;
  selected_categories: string[];
  opened_topics: string[];
  completed_topics: string[];
  last_route: ConversationRoute | null;
  last_category: "life" | "business" | null;
  last_material_slug: string | null;
  last_material_title: string | null;
  last_material_status: "opened" | "completed" | null;
  completed_count: number;
  engagement_score: number;
  last_followup_type: string | null;
  last_user_intent: string | null;
  last_interaction_at: string;
  last_followup_sent_at: string | null;
  next_followup_due_at: string | null;
  updated_at: string;
  journey_goal?: string | null;
  recommended_material_ids?: string[];
  material_feedback?: Record<string, MaterialFeedback>;
  active_days?: number;
  last_active_date?: string | null;
  reminders_enabled?: boolean;
  ai_map?: AiMapState | null;
  ai_map_followup_due_at?: string | null;
};

type UserLibraryProfilePatch = Partial<Omit<UserLibraryProfileRow, "user_id" | "updated_at" | "ai_map" | "ai_map_followup_due_at">>;

type LocalDatabase = {
  version: number;
  runtimeSettings?: RuntimeSettings;
  expertProfiles: ExpertProfileRow[];
  expertOffers: ExpertOfferRow[];
  expertFaq: ExpertFaqRow[];
  expertObjections: ExpertObjectionRow[];
  leads: LeadRow[];
  messages: MessageRow[];
  leadMaterials: LeadMaterialRow[];
  libraryMaterials: LibraryMaterialRow[];
  libraryProgress: LibraryProgressRow[];
  userEvents: UserEventRow[];
  userLibraryProfiles: UserLibraryProfileRow[];
  visualAssets?: VisualAsset[];
  broadcasts?: Broadcast[];
  broadcastRecipients?: (BroadcastRecipient & { broadcast_id: string })[];
  broadcastBlockedUsers?: string[];
};

type LocalStoreRuntime = {
  databasePromise: Promise<LocalDatabase> | null;
  writeQueue: Promise<void>;
};

const runtimeKey = Symbol.for("ai-neurosaler.local-store");
const globalWithStore = globalThis as typeof globalThis & {
  [runtimeKey]?: LocalStoreRuntime;
};

function getRuntime() {
  globalWithStore[runtimeKey] ??= {
    databasePromise: null,
    writeQueue: Promise.resolve(),
  };

  return globalWithStore[runtimeKey];
}

function getStoreMode() {
  if (process.env.LOCAL_DATA_MODE === "memory" || process.env.LOCAL_DATA_MODE === "file") {
    return process.env.LOCAL_DATA_MODE;
  }

  return process.env.VERCEL ? "memory" : "file";
}

function getDataFilePath() {
  return path.join(process.cwd(), ".data", "neurosaler.json");
}

function cloneSeedDatabase() {
  return structuredClone(seedDatabase) as LocalDatabase;
}

function ensureLibraryCollections(database: LocalDatabase) {
  const seed = cloneSeedDatabase();
  const seededMaterials = seed.libraryMaterials ?? [];

  if (!Array.isArray(database.libraryMaterials) || database.libraryMaterials.length === 0) {
    database.libraryMaterials = seededMaterials;
  } else {
    for (const seededMaterial of seededMaterials) {
      const existing = database.libraryMaterials.find(
        (material) =>
          material.category === seededMaterial.category && material.slug === seededMaterial.slug,
      );

      if (existing) Object.assign(existing, seededMaterial, { guidance: existing.guidance ?? seededMaterial.guidance });
      else database.libraryMaterials.push(seededMaterial);
    }

    for (const material of database.libraryMaterials) {
      if (
        (material.category === "life" &&
          (material.slug === "ai-life-start" || material.slug === "ai-life-focus")) ||
        (material.category === "business" &&
          (material.slug === "ai-business-start" || material.slug === "business-routine-automation"))
      ) {
        material.is_active = false;
      }
    }
  }
  database.libraryProgress ??= [];
  database.userEvents ??= [];
  database.userLibraryProfiles ??= [];
  // Upgrade file-mode broadcast records written before migration 018's model.
  for (const job of database.broadcasts ?? []) {
    const previous = String(job.status);
    const draft = ["input", "preparing", "preview", "editing"].includes(previous);
    job.draft_status ??= draft ? previous as NonNullable<Broadcast["draft_status"]> : null;
    if (draft || previous === "queued") job.status = "pending";
    else if (previous === "sending") job.status = "processing";
    job.created_at ??= job.updated_at;
    job.cursor ??= job.sent + job.failed;
    job.started_at ??= ["sending", "completed"].includes(previous) ? job.updated_at : null;
    job.finished_at ??= ["completed", "cancelled"].includes(previous) ? job.updated_at : null;
    job.last_error ??= null;
    job.notified_at ??= null;
  }
  return database;
}

function applyEnvironmentOverrides(database: LocalDatabase) {
  const activeProfile = database.expertProfiles.find((profile) => profile.is_active);
  const giftUrl = process.env.NEIRO_GIFT_URL?.trim();

  if (activeProfile && giftUrl) {
    activeProfile.gift_url = giftUrl;
  }

  return database;
}

function isConfiguredUrl(value: string | null | undefined) {
  if (!value) {
    return false;
  }

  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname !== "example.com";
  } catch {
    return false;
  }
}

function isLocalDatabase(value: unknown): value is LocalDatabase {
  if (!value || typeof value !== "object") {
    return false;
  }

  const database = value as Partial<LocalDatabase>;
  return (
    database.version === 1 &&
    Array.isArray(database.expertProfiles) &&
    Array.isArray(database.expertOffers) &&
    Array.isArray(database.expertFaq) &&
    Array.isArray(database.expertObjections) &&
    Array.isArray(database.leads) &&
    Array.isArray(database.messages) &&
    Array.isArray(database.leadMaterials)
  );
}

async function persistDatabase(database: LocalDatabase) {
  if (getStoreMode() === "memory") {
    return;
  }

  const dataFilePath = getDataFilePath();
  await mkdir(path.dirname(dataFilePath), { recursive: true });
  await writeFile(dataFilePath, `${JSON.stringify(database)}\n`, "utf8");
}

async function loadDatabase() {
  if (getStoreMode() === "memory") {
    return applyEnvironmentOverrides(ensureLibraryCollections(cloneSeedDatabase()));
  }

  const dataFilePath = getDataFilePath();

  try {
    const parsed = JSON.parse(await readFile(dataFilePath, "utf8")) as unknown;

    if (!isLocalDatabase(parsed)) {
      throw new Error(`Unsupported local data schema in ${dataFilePath}.`);
    }

    return applyEnvironmentOverrides(ensureLibraryCollections(parsed));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;

    if (code !== "ENOENT") {
      throw error;
    }

    const database = applyEnvironmentOverrides(ensureLibraryCollections(cloneSeedDatabase()));
    await persistDatabase(database);
    return database;
  }
}

async function getDatabase() {
  const runtime = getRuntime();
  runtime.databasePromise ??= loadDatabase();
  return runtime.databasePromise;
}

async function readDatabase<T>(reader: (database: LocalDatabase) => T) {
  const runtime = getRuntime();
  await runtime.writeQueue;
  return reader(await getDatabase());
}

async function mutateDatabase<T>(mutator: (database: LocalDatabase) => T) {
  const runtime = getRuntime();
  const previousWrite = runtime.writeQueue;
  let releaseWrite: () => void = () => undefined;
  runtime.writeQueue = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });

  await previousWrite;

  try {
    const database = await getDatabase();
    const result = mutator(database);
    await persistDatabase(database);
    return result;
  } finally {
    releaseWrite();
  }
}

export async function getActiveExpertProfile() {
  return readDatabase((database) => database.expertProfiles.find((profile) => profile.is_active) ?? null);
}

const BROADCAST_EXCLUDED_STATUSES = new Set(["blocked", "inactive", "deleted", "deactivated"]);
function broadcastEvent(database: LocalDatabase, job: Broadcast, eventName: "broadcast_created" | "broadcast_sent") {
  const admin = database.leads.find(lead => lead.telegram_user_id === job.admin_id);
  if (admin) database.userEvents.push({ id: randomUUID(), user_id: admin.id, event_name: eventName,
    material_id: null, category: null, metadata: { broadcast_id: job.id, sent: job.sent, failed: job.failed, total: job.total }, created_at: new Date().toISOString() });
}

// Same transactional operations as migration 017; local storage is single-process only.
export const broadcastStorage: BroadcastStorage = {
  async markBroadcastNotified(id) {
    await mutateDatabase(db => {
      const job = db.broadcasts?.find(j => j.id === id && j.status === "completed");
      if (job) job.notified_at ??= new Date().toISOString();
    });
  },
  async getBroadcastById(id) {
    return readDatabase(db => structuredClone(db.broadcasts?.find(j => j.id === id) ?? null));
  },
  async failBroadcast(id, reason) {
    return mutateDatabase(db => {
      const job = db.broadcasts?.find(j => j.id === id && !j.draft_status && ["pending", "processing"].includes(j.status) && (!j.lock_until || j.lock_until <= new Date().toISOString()));
      if (!job) return null;
      Object.assign(job, { status: "failed", last_error: reason.slice(0, 200), finished_at: new Date().toISOString(), lock_until: null, lock_token: null });
      return structuredClone(job);
    });
  },
  async resumeBroadcast(id) {
    return mutateDatabase(db => {
      const job = db.broadcasts?.find(j => j.id === id && j.status === "failed");
      if (!job) return null;
      Object.assign(job, { status: "pending", finished_at: null, last_error: null, revision: job.revision + 1, next_attempt_at: new Date().toISOString() });
      return structuredClone(job);
    });
  },
  async getAdminBroadcast(adminId) {
    return readDatabase(db => structuredClone((db.broadcasts ?? []).filter(j => j.admin_id === adminId).at(-1) ?? null));
  },
  async createBroadcast(adminId, chatId) {
    return mutateDatabase(db => {
      const jobs = db.broadcasts ??= [];
      const current = jobs.filter(j => j.admin_id === adminId).at(-1);
      if (current && !["completed", "cancelled"].includes(current.status)) return structuredClone(current);
      const now = new Date().toISOString();
      const job: Broadcast = { id: randomUUID(), admin_id: adminId, chat_id: chatId, revision: 0, status: "pending", draft_status: "input",
        cursor: 0, created_at: now, started_at: null, finished_at: null, last_error: null, notified_at: null,
        text: "", photo_file_id: null, updated_at: now, sent: 0, failed: 0, total: 0,
        lock_token: null, lock_until: null, next_attempt_at: now };
      jobs.push(job);
      return structuredClone(job);
    });
  },
  async patchBroadcast(id, revision, patch) {
    return mutateDatabase(db => {
      const job = db.broadcasts?.find(j => j.id === id && j.revision === revision && (j.draft_status || (j.status === "failed" && patch.status === "cancelled")));
      if (!job || !["input", "preparing", "preview", "editing", "cancelled"].includes(patch.status)) return null;
      const { status, ...content } = patch;
      Object.assign(job, content, { draft_status: status === "cancelled" ? null : status, status: status === "cancelled" ? "cancelled" : "pending",
        finished_at: status === "cancelled" ? new Date().toISOString() : null, revision: job.revision + 1, updated_at: new Date().toISOString() });
      return structuredClone(job);
    });
  },
  async enqueueBroadcast(id, revision, excludedIds) {
    return mutateDatabase(db => {
      const job = db.broadcasts?.find(j => j.id === id && j.revision === revision && j.draft_status === "preview");
      if (!job || !job.text) return null;
      const recipients = db.broadcastRecipients ??= [];
      const seen = new Set<number>();
      for (const lead of db.leads) {
        if (lead.telegram_user_id === job.admin_id || excludedIds.includes(lead.telegram_user_id) || BROADCAST_EXCLUDED_STATUSES.has(lead.status.toLowerCase()) ||
          db.broadcastBlockedUsers?.includes(lead.id) || lead.telegram_chat_id <= 0 || seen.has(lead.telegram_chat_id)) continue;
        seen.add(lead.telegram_chat_id);
        recipients.push({ broadcast_id: id, user_id: lead.id, chat_id: lead.telegram_chat_id, status: "pending", photo_sent: false });
      }
      Object.assign(job, { status: "pending", draft_status: null, revision: job.revision + 1, total: seen.size, updated_at: new Date().toISOString() });
      broadcastEvent(db, job, "broadcast_created");
      return structuredClone(job);
    });
  },
  async claimBroadcastBatch(token, nowIso, jobId) {
    return mutateDatabase(db => {
      const jobs = db.broadcasts ??= [];
      const expiredIds = jobs.filter(j => ["completed", "cancelled"].includes(j.status) && Date.parse(j.updated_at) < Date.parse(nowIso) - 30 * 86_400_000).map(j => j.id);
      db.broadcasts = jobs.filter(j => !expiredIds.includes(j.id));
      db.broadcastRecipients = (db.broadcastRecipients ?? []).filter(r => !expiredIds.includes(r.broadcast_id));
      // One global worker, including a Telegram-imposed cooldown.
      if (db.broadcasts.some(j => !j.draft_status && ["pending", "processing"].includes(j.status) && ((j.lock_until ?? "") > nowIso || j.next_attempt_at > nowIso))) return null;
      const job = db.broadcasts.find(j => !j.draft_status && ["pending", "processing"].includes(j.status) && (!jobId || j.id === jobId));
      if (!job) return null;
      const rows = db.broadcastRecipients.filter(r => r.broadcast_id === job.id);
      for (const r of rows) {
        const lead = db.leads.find(l => l.id === r.user_id);
        if (r.status === "processing" || (r.status === "pending" && (!lead || BROADCAST_EXCLUDED_STATUSES.has(lead.status.toLowerCase()) || db.broadcastBlockedUsers?.includes(r.user_id)))) r.status = "failed";
      }
      const batch = rows.filter(r => r.status === "pending").slice(0, 50);
      Object.assign(job, { status: "processing", started_at: job.started_at ?? nowIso, lock_token: token, lock_until: new Date(Date.parse(nowIso) + 120_000).toISOString() });
      return structuredClone({ job, recipients: batch });
    });
  },
  async settleBroadcastBatch(id, token, receipts, release, retryAt) {
    return mutateDatabase(db => {
      const job = db.broadcasts?.find(j => j.id === id && j.lock_token === token && j.status === "processing");
      if (!job || !job.lock_until || job.lock_until <= new Date().toISOString()) return null;
      const rows = (db.broadcastRecipients ?? []).filter(r => r.broadcast_id === id);
      for (const receipt of receipts) {
        const row = rows.find(r => r.user_id === receipt.user_id && (r.status === "processing" || (r.status === "pending" && receipt.status === "processing")));
        if (!row) continue;
        Object.assign(row, { status: receipt.status, photo_sent: receipt.photo_sent ?? row.photo_sent });
        if (receipt.blocked) { const blocked = db.broadcastBlockedUsers ??= []; if (!blocked.includes(row.user_id)) blocked.push(row.user_id); }
      }
      job.sent = rows.filter(r => r.status === "sent").length;
      job.failed = rows.filter(r => r.status === "failed").length;
      job.cursor = job.sent + job.failed;
      if (release) {
        // Remaining rows were never attempted by this worker.
        for (const r of rows) if (r.status === "processing") r.status = "pending";
        Object.assign(job, { lock_token: null, lock_until: null, next_attempt_at: retryAt, revision: job.revision + 1, updated_at: new Date().toISOString() });
        if (!rows.some(r => r.status === "pending")) { job.status = "completed"; job.finished_at = new Date().toISOString(); broadcastEvent(db, job, "broadcast_sent"); }
      }
      return structuredClone(job);
    });
  },
};

export async function getActiveExpertOffers(expertProfileId: string) {
  return readDatabase((database) =>
    database.expertOffers
      .filter((offer) => offer.expert_profile_id === expertProfileId && offer.is_active)
      .sort((a, b) => a.created_at.localeCompare(b.created_at)),
  );
}

export async function getActiveExpertFaq(expertProfileId: string) {
  return readDatabase((database) =>
    database.expertFaq
      .filter((item) => item.expert_profile_id === expertProfileId && item.is_active)
      .sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at)),
  );
}

export async function getActiveExpertObjections(expertProfileId: string) {
  return readDatabase((database) =>
    database.expertObjections
      .filter((item) => item.expert_profile_id === expertProfileId && item.is_active)
      .sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at)),
  );
}

export async function getLeadByTelegramUserId(telegramUserId: number) {
  return readDatabase(
    (database) => database.leads.find((lead) => lead.telegram_user_id === telegramUserId) ?? null,
  );
}

export async function getLeadById(leadId: string) {
  return readDatabase((database) => database.leads.find((lead) => lead.id === leadId) ?? null);
}

export async function getDueGiftFollowupLeads(nowIso: string, limit = 20) {
  return readDatabase((database) =>
    database.leads
      .filter(
        (lead) =>
          Boolean(lead.gift_followup_due_at) &&
          lead.gift_followup_due_at! <= nowIso &&
          !lead.gift_link_clicked_at &&
          !lead.gift_followup_sent_at,
      )
      .sort((a, b) => a.gift_followup_due_at!.localeCompare(b.gift_followup_due_at!))
      .slice(0, limit),
  );
}

export async function getRecentMessagesByLeadId(leadId: string, limit = 10) {
  return readDatabase((database) =>
    database.messages
      .filter((message) => message.lead_id === leadId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit),
  );
}

export async function getLeadMaterialsCount(leadId: string) {
  return readDatabase(
    (database) => database.leadMaterials.filter((material) => material.lead_id === leadId).length,
  );
}

export async function createLeadMaterial(input: LeadMaterialInsertInput) {
  return mutateDatabase((database) => {
    const material: LeadMaterialRow = {
      id: randomUUID(),
      lead_id: input.leadId,
      material_type: input.materialType,
      source_url: input.sourceUrl ?? null,
      telegram_file_id: input.telegramFileId ?? null,
      file_name: input.fileName ?? null,
      raw_text: input.rawText ?? null,
      analysis: input.analysis ?? null,
      status: input.status ?? "received",
      created_at: new Date().toISOString(),
    };

    database.leadMaterials.push(material);
    return material;
  });
}

export async function updateLeadMaterialById(
  materialId: string,
  input: Partial<Pick<LeadMaterialInsertInput, "analysis" | "status" | "rawText">>,
) {
  return mutateDatabase((database) => {
    const material = database.leadMaterials.find((item) => item.id === materialId);

    if (!material) {
      return null;
    }

    if (input.analysis !== undefined) material.analysis = input.analysis;
    if (input.status !== undefined) material.status = input.status;
    if (input.rawText !== undefined) material.raw_text = input.rawText;
    return material;
  });
}

export async function createLead(input: LeadUpsertInput) {
  return mutateDatabase((database) => {
    const existingLead = database.leads.find((lead) => lead.telegram_user_id === input.telegramUserId);

    if (existingLead) {
      throw new Error(`Lead for Telegram user ${input.telegramUserId} already exists.`);
    }

    const now = new Date().toISOString();
    const lead: LeadRow = {
      id: randomUUID(),
      expert_profile_id: input.expertProfileId,
      telegram_user_id: input.telegramUserId,
      telegram_chat_id: input.telegramChatId,
      telegram_username: input.telegramUsername,
      first_name: input.firstName,
      last_name: input.lastName,
      source: input.source,
      status: input.status,
      current_stage: input.currentStage,
      matched_offer: input.matchedOffer,
      last_user_message: input.lastUserMessage,
      audit_request: input.auditRequest ?? null,
      audit_requested_at: input.auditRequestedAt ?? null,
      warmth_level: input.warmthLevel,
      gift_link_clicked_at: input.giftLinkClickedAt ?? null,
      gift_followup_due_at: input.giftFollowupDueAt ?? null,
      gift_followup_sent_at: input.giftFollowupSentAt ?? null,
      created_at: now,
      updated_at: now,
    };

    database.leads.push(lead);
    return lead;
  });
}

export async function updateLeadById(leadId: string, input: Partial<LeadUpsertInput>) {
  return mutateDatabase((database) => {
    const lead = database.leads.find((item) => item.id === leadId);

    if (!lead) {
      return null;
    }

    if (input.expertProfileId !== undefined) lead.expert_profile_id = input.expertProfileId;
    if (input.telegramUserId !== undefined) lead.telegram_user_id = input.telegramUserId;
    if (input.telegramChatId !== undefined) lead.telegram_chat_id = input.telegramChatId;
    if (input.telegramUsername !== undefined) lead.telegram_username = input.telegramUsername;
    if (input.auditRequest !== undefined) lead.audit_request = input.auditRequest;
    if (input.auditRequestedAt !== undefined) lead.audit_requested_at = input.auditRequestedAt;
    if (input.firstName !== undefined) lead.first_name = input.firstName;
    if (input.lastName !== undefined) lead.last_name = input.lastName;
    if (input.source !== undefined) lead.source = input.source;
    if (input.status !== undefined) lead.status = input.status;
    if (input.currentStage !== undefined) lead.current_stage = input.currentStage;
    if (input.matchedOffer !== undefined) lead.matched_offer = input.matchedOffer;
    if (input.lastUserMessage !== undefined) lead.last_user_message = input.lastUserMessage;
    if (input.warmthLevel !== undefined) lead.warmth_level = input.warmthLevel;
    if (input.giftLinkClickedAt !== undefined) lead.gift_link_clicked_at = input.giftLinkClickedAt;
    if (input.giftFollowupDueAt !== undefined) lead.gift_followup_due_at = input.giftFollowupDueAt;
    if (input.giftFollowupSentAt !== undefined) lead.gift_followup_sent_at = input.giftFollowupSentAt;
    lead.updated_at = new Date().toISOString();
    return lead;
  });
}

export async function insertMessage(input: MessageInsertInput, keep?: number) {
  return mutateDatabase((database) => {
    const message: MessageRow = {
      id: randomUUID(),
      lead_id: input.leadId,
      expert_profile_id: input.expertProfileId,
      direction: input.direction,
      channel: input.channel,
      telegram_message_id: input.telegramMessageId,
      text: input.text,
      message_type: input.messageType,
      created_at: new Date().toISOString(),
    };

    database.messages.push(message);
    if (keep !== undefined) pruneDatabaseMessages(database, input.leadId, keep);
    return message;
  });
}

export async function pruneMessagesByLeadId(leadId: string, keep: number) {
  return mutateDatabase((database) => pruneDatabaseMessages(database, leadId, keep));
}

function pruneDatabaseMessages(database: LocalDatabase, leadId: string, keep: number) {
  const keptIds = new Set(
    database.messages
      .filter((message) => message.lead_id === leadId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, keep)
      .map((message) => message.id),
  );
  database.messages = database.messages.filter(
    (message) => message.lead_id !== leadId || keptIds.has(message.id),
  );
}

export async function getLocalStoreSummary() {
  return readDatabase((database) => ({
    mode: getStoreMode(),
    file: getStoreMode() === "file" ? getDataFilePath() : null,
    expert: database.expertProfiles.find((profile) => profile.is_active)?.expert_name ?? null,
    giftReady: isConfiguredUrl(database.expertProfiles.find((profile) => profile.is_active)?.gift_url),
    offers: database.expertOffers.filter((offer) => offer.is_active).length,
    faq: database.expertFaq.filter((item) => item.is_active).length,
    objections: database.expertObjections.filter((item) => item.is_active).length,
    leads: database.leads.length,
    messages: database.messages.length,
    materials: database.leadMaterials.length,
  }));
}

function getDefaultRuntimeSettings(): RuntimeSettings {
  return {
    entryFlowMode: process.env.NEIRO_ENTRY_FLOW_MODE === "gift" ? "gift" : "quiz",
    giftFollowupsEnabled: process.env.GIFT_FOLLOWUPS_ENABLED !== "false",
  };
}

export async function getRuntimeSettings() {
  return readDatabase((database) => database.runtimeSettings ?? getDefaultRuntimeSettings());
}

export async function updateRuntimeSettings(input: Partial<RuntimeSettings>) {
  return mutateDatabase((database) => {
    const current = database.runtimeSettings ?? getDefaultRuntimeSettings();
    database.runtimeSettings = { ...current, ...input };
    return database.runtimeSettings;
  });
}

export async function getAdminOverview() {
  return readDatabase((database) => {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const qualified = database.leads.filter((lead) =>
      ["qualified", "needs_manual_followup"].includes(lead.status),
    ).length;
    const converted = database.leads.filter(
      (lead) =>
        lead.status === "needs_manual_followup" ||
        /(booked|confirmed|handoff)/.test(lead.current_stage),
    ).length;

    return {
      totalLeads: database.leads.length,
      leadsToday: database.leads.filter((lead) => Date.parse(lead.created_at) >= dayAgo).length,
      leadsWeek: database.leads.filter((lead) => Date.parse(lead.created_at) >= weekAgo).length,
      qualified,
      converted,
      qualificationRate: database.leads.length ? Math.round((qualified / database.leads.length) * 100) : 0,
      conversionRate: database.leads.length ? Math.round((converted / database.leads.length) * 100) : 0,
      dialogues: new Set(database.messages.map((message) => message.lead_id)).size,
      incomingMessages: database.messages.filter((message) => message.direction === "incoming").length,
      outgoingMessages: database.messages.filter((message) => message.direction === "outgoing").length,
    };
  });
}

export async function getAdminAnalytics(period: AnalyticsPeriod) {
  return readDatabase((database) => buildAdminAnalytics(database.leads, database.userEvents, period));
}

export async function getAdminLeads() {
  return readDatabase((database) => {
    const messageMetadata = new Map<string, { count: number; last: string }>();
    for (const message of database.messages) {
      const current = messageMetadata.get(message.lead_id) ?? { count: 0, last: "" };
      current.count++;
      if (message.created_at > current.last) current.last = message.created_at;
      messageMetadata.set(message.lead_id, current);
    }
    return [...database.leads]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((lead) => ({
        ...lead,
        messageCount: messageMetadata.get(lead.id)?.count ?? 0,
        lastMessageAt: messageMetadata.get(lead.id)?.last ?? null,
      }));
  });
}

export async function getRecentLeadDialogues(limit = 8) {
  const leads = await getAdminLeads();
  return leads.filter((lead) => lead.messageCount > 0).slice(0, limit);
}

export async function getLeadDialogue(leadId: string, limit = 12) {
  return readDatabase((database) => {
    const lead = database.leads.find((item) => item.id === leadId) ?? null;
    const messages = database.messages
      .filter((message) => message.lead_id === leadId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
      .reverse();
    return { lead, messages };
  });
}

export async function getActiveLibraryMaterials(category?: string) {
  return readDatabase((database) =>
    database.libraryMaterials
      .filter((material) => material.is_active && (!category || material.category === category))
      .sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at)),
  );
}

export async function getLibraryMaterialById(materialId: string) {
  return readDatabase(
    (database) => database.libraryMaterials.find((material) => material.id === materialId) ?? null,
  );
}

export async function getActiveLibraryMaterialBySlug(category: string, slug: string) {
  return readDatabase(
    (database) =>
      database.libraryMaterials.find(
        (material) => material.is_active && material.category === category && material.slug === slug,
      ) ?? null,
  );
}

export async function getLibraryProgress(userId: string, materialIds: string[]) {
  const ids = new Set(materialIds);
  return readDatabase((database) =>
    database.libraryProgress.filter(
      (progress) => progress.user_id === userId && ids.has(progress.material_id),
    ),
  );
}

export async function upsertLibraryProgress(
  userId: string,
  materialId: string,
  status: LibraryProgressStatus,
) {
  return mutateDatabase((database) => {
    const existing = database.libraryProgress.find(
      (progress) => progress.user_id === userId && progress.material_id === materialId,
    );
    const rank: Record<LibraryProgressStatus, number> = { not_started: 0, opened: 1, completed: 2 };
    const now = new Date().toISOString();

    if (existing) {
      if (rank[status] > rank[existing.status]) existing.status = status;
      existing.updated_at = now;
      return existing;
    }

    const progress: LibraryProgressRow = {
      id: randomUUID(),
      user_id: userId,
      material_id: materialId,
      status,
      created_at: now,
      updated_at: now,
    };
    database.libraryProgress.push(progress);
    return progress;
  });
}

export async function insertUserEvent(input: {
  userId: string;
  eventName: UserEventName;
  materialId?: string | null;
  category?: string | null;
  metadata?: Record<string, unknown>;
}) {
  return mutateDatabase((database) => {
    const event: UserEventRow = {
      id: randomUUID(),
      user_id: input.userId,
      event_name: input.eventName,
      material_id: input.materialId ?? null,
      category: input.category ?? null,
      metadata: input.metadata ?? {},
      created_at: new Date().toISOString(),
    };
    database.userEvents.push(event);
    return event;
  });
}

export async function hasUserEvent(userId: string, eventName: UserEventName, category?: string | null) {
  return readDatabase((database) =>
    database.userEvents.some(
      (event) =>
        event.user_id === userId &&
        event.event_name === eventName &&
        (category === undefined || event.category === category),
    ),
  );
}

export async function claimPredictionBallSpin(userId: string, result: string) {
  return mutateDatabase((database) => {
    const now = Date.now();
    if (database.userEvents.some((event) =>
      event.user_id === userId && event.event_name === "prediction_ball_spun" &&
      Date.parse(event.created_at) > now - 86_400_000,
    )) return false;

    database.userEvents.push({
      id: randomUUID(),
      user_id: userId,
      event_name: "prediction_ball_spun",
      material_id: null,
      category: null,
      metadata: { result },
      created_at: new Date(now).toISOString(),
    });
    return true;
  });
}

export async function getRecentUserEvents(userId: string, limit = 100) {
  return readDatabase((database) =>
    database.userEvents
      .filter((event) => event.user_id === userId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit),
  );
}

export async function getUserLibraryProfile(userId: string) {
  return readDatabase(
    (database) => database.userLibraryProfiles.find((profile) => profile.user_id === userId) ?? null,
  );
}

export async function upsertUserLibraryProfile(userId: string, input: UserLibraryProfilePatch) {
  return mutateDatabase((database) => {
    const now = new Date().toISOString();
    let profile = database.userLibraryProfiles.find((item) => item.user_id === userId);

    if (!profile) {
      profile = {
        user_id: userId,
        selected_categories: [],
        opened_topics: [],
        completed_topics: [],
        last_route: null,
        last_category: null,
        last_material_slug: null,
        last_material_title: null,
        last_material_status: null,
        completed_count: 0,
        engagement_score: 0,
        last_followup_type: null,
        last_user_intent: null,
        last_interaction_at: now,
        last_followup_sent_at: null,
        next_followup_due_at: null,
        updated_at: now,
      };
      database.userLibraryProfiles.push(profile);
    }

    Object.assign(profile, input, { updated_at: now });
    return profile;
  });
}

export async function getDueLibraryFollowupProfiles(nowIso: string, limit = 20) {
  return readDatabase((database) =>
    database.userLibraryProfiles
      .filter(
        (profile) =>
          Boolean(profile.next_followup_due_at) && profile.next_followup_due_at! <= nowIso,
      )
      .sort((a, b) => a.next_followup_due_at!.localeCompare(b.next_followup_due_at!))
      .slice(0, limit),
  );
}

export async function recordUserActivity(userId: string) {
  if (!await getUserLibraryProfile(userId)) await upsertUserLibraryProfile(userId, {});
  await mutateDatabase((database) => {
    const profile = database.userLibraryProfiles.find((item) => item.user_id === userId)!;
    const now = new Date().toISOString();
    const date = now.slice(0, 10);
    if (profile.last_active_date !== date) profile.active_days = (profile.active_days ?? 0) + 1;
    profile.last_active_date = date;
    profile.last_interaction_at = now;
  });
}

export async function completeLibraryMaterial(userId: string, materialId: string) {
  await mutateDatabase((database) => {
    const material = database.libraryMaterials.find((item) => item.id === materialId && item.is_active);
    if (!material) throw new Error("Active material not found");
    const existing = database.libraryProgress.find((item) => item.user_id === userId && item.material_id === materialId);
    if (existing?.status === "completed") return;
    const now = new Date().toISOString();
    if (existing) { existing.status = "completed"; existing.updated_at = now; }
    else database.libraryProgress.push({ id: randomUUID(), user_id: userId, material_id: materialId, status: "completed", created_at: now, updated_at: now });
    database.userEvents.push({ id: randomUUID(), user_id: userId, event_name: "material_completed", material_id: materialId, category: material.category,
      metadata: { topic: material.topic, slug: material.slug, title: material.title, route: material.category, status: "completed" }, created_at: now });
  });
}

export async function grantUserReward(userId: string, key: string, metadata: Record<string, unknown>) {
  return mutateDatabase((database) => {
    if (database.userEvents.some((event) => event.user_id === userId && event.event_name === "reward_unlocked" && event.category === key)) return false;
    database.userEvents.push({ id: randomUUID(), user_id: userId, event_name: "reward_unlocked", category: key,
      material_id: null, metadata, created_at: new Date().toISOString() });
    return true;
  });
}

export async function getUserRewards(userId: string) {
  return readDatabase((database) => database.userEvents.filter((event) => event.user_id === userId && event.event_name === "reward_unlocked").slice(0, 100));
}

export async function saveAiMap(userId: string, expectedVersion: string | null, state: AiMapState, dueAt: string | null) {
  if (JSON.stringify(state).length > 16000 || state.answers.length > 5) throw new Error("AI map exceeds bounded state");
  return mutateDatabase((db) => {
    const profile = db.userLibraryProfiles.find(p => p.user_id === userId);
    if (!profile || (profile.ai_map?.version ?? null) !== expectedVersion) return false;
    profile.ai_map = structuredClone(state);
    profile.ai_map_followup_due_at = dueAt;
    return true;
  });
}

export async function stopAiMapFollowups(userId: string) {
  await mutateDatabase((db) => {
    const p = db.userLibraryProfiles.find(p => p.user_id === userId);
    if (p?.ai_map) p.ai_map = { ...p.ai_map, stopped: true, version: randomUUID() };
    if (p) p.ai_map_followup_due_at = null;
  });
}

export async function getDueAiMapProfiles(nowIso: string, limit = 50) {
  return readDatabase(db => structuredClone(db.userLibraryProfiles.filter(p => p.ai_map_followup_due_at && p.ai_map_followup_due_at <= nowIso)
    .sort((a, b) => a.ai_map_followup_due_at!.localeCompare(b.ai_map_followup_due_at!)).slice(0, limit)));
}

export async function claimAiMapFollowup(userId: string, version: string, step: number, nowIso: string, nextDue: string | null) {
  return mutateDatabase(db => {
    const p = db.userLibraryProfiles.find(p => p.user_id === userId);
    const lead = db.leads.find(l => l.id === userId);
    if (!p?.ai_map || p.ai_map.version !== version || p.ai_map.stopped || !p.ai_map.resultShownAt || p.reminders_enabled === false ||
      !lead || !["active", "new"].includes(lead.status) || lead.audit_requested_at || /handoff|audit_request/.test(lead.current_stage) ||
      !p.ai_map_followup_due_at || p.ai_map_followup_due_at > nowIso || step <= p.ai_map.followupStep || step > 4) return false;
    p.ai_map = { ...p.ai_map, followupStep: step };
    p.ai_map_followup_due_at = nextDue;
    return true;
  });
}

export async function getVisualAsset(key: string) {
  return readDatabase(db => structuredClone(db.visualAssets?.find(a => a.screen_key === key) ?? null));
}

export async function claimVisualAsset(key: string, token: string, nowIso: string, retryAt: string) {
  return mutateDatabase(db => {
    db.visualAssets ??= [];
    const asset = db.visualAssets.find(a => a.screen_key === key);
    if (asset && (asset.file_id || asset.retry_at > nowIso)) return false;
    if (asset) Object.assign(asset, { claim_token: token, retry_at: retryAt });
    else db.visualAssets.push({ screen_key: key, file_id: null, claim_token: token, retry_at: retryAt });
    return true;
  });
}

export async function finishVisualAsset(key: string, token: string, fileId: string | null, retryAt: string) {
  await mutateDatabase(db => {
    const asset = db.visualAssets?.find(a => a.screen_key === key && a.claim_token === token);
    if (asset) Object.assign(asset, { file_id: fileId, retry_at: retryAt });
  });
}

export async function claimLibraryFollowup(userId: string, dueAt: string, nowIso: string, lastInteractionAt: string) {
  return mutateDatabase((database) => {
    const profile = database.userLibraryProfiles.find((item) => item.user_id === userId);
    if (!profile || profile.last_interaction_at !== lastInteractionAt || profile.reminders_enabled === false || profile.next_followup_due_at !== dueAt || dueAt > nowIso) return false;
    if (profile.last_followup_sent_at && Date.parse(nowIso) - Date.parse(profile.last_followup_sent_at) < 86_400_000) return false;
    profile.next_followup_due_at = null;
    profile.last_followup_sent_at = nowIso;
    return true;
  });
}

export type {
  ExpertFaqRow,
  ExpertObjectionRow,
  ExpertOfferRow,
  ExpertProfileRow,
  LeadMaterialRow,
  LeadRow,
  LibraryMaterialRow,
  LibraryProgressRow,
  LibraryProgressStatus,
  MessageRow,
  RuntimeSettings,
  UserEventRow,
  UserLibraryProfileRow,
};
