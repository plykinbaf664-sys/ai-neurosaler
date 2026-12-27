import type { BroadcastStorage } from "@/lib/broadcast-types";

export type LeadRow = {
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

export type ExpertProfileRow = {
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

export type ExpertOfferRow = {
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

export type ExpertFaqRow = {
  id: string;
  expert_profile_id: string;
  question: string;
  answer: string;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type ExpertObjectionRow = {
  id: string;
  expert_profile_id: string;
  objection: string;
  response: string;
  sort_order: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type MessageRow = {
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

export type LeadMaterialRow = {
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

export type LeadUpsertInput = {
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

export type LeadMaterialInsertInput = {
  leadId: string;
  materialType: "pdf" | "url" | "text" | "unknown";
  sourceUrl?: string | null;
  telegramFileId?: string | null;
  fileName?: string | null;
  rawText?: string | null;
  analysis?: string | null;
  status?: "received" | "analyzed" | "failed";
};

export type MessageInsertInput = {
  leadId: string;
  expertProfileId: string | null;
  direction: "incoming" | "outgoing";
  channel: "telegram";
  telegramMessageId: number | null;
  text: string;
  messageType: MessageRow["message_type"];
};

export type RuntimeSettings = {
  entryFlowMode: "quiz" | "gift";
  giftFollowupsEnabled: boolean;
};

export type StorageSummary = {
  driver: "local" | "supabase" | "postgres";
  mode: "file" | "memory" | "supabase" | "postgres";
  file: string | null;
  expert: string | null;
  giftReady: boolean;
  offers: number;
  faq: number;
  objections: number;
  leads: number;
  messages: number;
  materials: number;
};

export type AdminOverview = {
  totalLeads: number;
  leadsToday: number;
  leadsWeek: number;
  qualified: number;
  converted: number;
  qualificationRate: number;
  conversionRate: number;
  dialogues: number;
  incomingMessages: number;
  outgoingMessages: number;
};

export type AdminLeadRow = LeadRow & { messageCount: number; lastMessageAt: string | null };
export type StoredRowRef = { id: string };

export type LibraryCategory = string;

export type MaterialGuidance = { when_to_use: string; outcome: string; steps: string[] };
export type MaterialFeedback = "needs_help" | "not_relevant" | "applied";

export type LibraryMaterialRow = {
  id: string;
  slug: string;
  title: string;
  short_description: string;
  guidance?: MaterialGuidance | null;
  category: LibraryCategory;
  topic: string;
  url: string;
  position: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type LibraryProgressStatus = "not_started" | "opened" | "completed";

export type LibraryProgressRow = {
  id: string;
  user_id: string;
  material_id: string;
  status: LibraryProgressStatus;
  created_at: string;
  updated_at: string;
};

export type UserEventName =
  | "threads_agent_opened"
  | "threads_agent_checkout_started"
  | "threads_agent_purchased"
  | "threads_agent_delivered"
  | "broadcast_created" | "broadcast_sent"
  | "ai_map_started"
  | "ai_map_completed"
  | "ai_map_result_shown"
  | "ai_map_material_clicked"
  | "audit_cta_clicked"
  | "welcome_video_sent"
  | "generated_visual_sent"
  | "ai_map_followup_sent"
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

export type UserEventRow = {
  id: string;
  user_id: string;
  event_name: UserEventName;
  material_id: string | null;
  category: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

export type ConversationRoute = "marketing" | "life" | "business";

export type UserLibraryProfileRow = {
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

export type AiMapState = {
  version: string;
  answers: string[];
  result?: { processKeys: string[]; materialIds: string[]; text: string };
  completedAt?: string;
  resultShownAt?: string;
  followupStep: number;
  stopped: boolean;
};

export type VisualAsset = { screen_key: string; file_id: string | null; claim_token: string; retry_at: string };

export type UserLibraryProfilePatch = Partial<Omit<UserLibraryProfileRow, "user_id" | "updated_at" | "ai_map" | "ai_map_followup_due_at">>;

export type UserEventInsertInput = {
  userId: string;
  eventName: UserEventName;
  materialId?: string | null;
  category?: string | null;
  metadata?: Record<string, unknown>;
};

export interface StorageAdapter extends BroadcastStorage {
  saveAiMap(userId: string, expectedVersion: string | null, state: AiMapState, dueAt: string | null): Promise<boolean>;
  stopAiMapFollowups(userId: string): Promise<void>;
  getDueAiMapProfiles(nowIso: string, limit?: number): Promise<UserLibraryProfileRow[]>;
  claimAiMapFollowup(userId: string, version: string, step: number, nowIso: string, nextDue: string | null): Promise<boolean>;
  getVisualAsset(key: string): Promise<VisualAsset | null>;
  claimVisualAsset(key: string, token: string, nowIso: string, retryAt: string): Promise<boolean>;
  finishVisualAsset(key: string, token: string, fileId: string | null, retryAt: string): Promise<void>;
  getActiveExpertProfile(): Promise<ExpertProfileRow | null>;
  getActiveExpertOffers(expertProfileId: string): Promise<ExpertOfferRow[]>;
  getActiveExpertFaq(expertProfileId: string): Promise<ExpertFaqRow[]>;
  getActiveExpertObjections(expertProfileId: string): Promise<ExpertObjectionRow[]>;
  getLeadByTelegramUserId(telegramUserId: number): Promise<LeadRow | null>;
  getLeadById(leadId: string): Promise<LeadRow | null>;
  getDueGiftFollowupLeads(nowIso: string, limit?: number): Promise<LeadRow[]>;
  getRecentMessagesByLeadId(leadId: string, limit?: number): Promise<MessageRow[]>;
  getLeadMaterialsCount(leadId: string): Promise<number>;
  createLeadMaterial(input: LeadMaterialInsertInput): Promise<StoredRowRef>;
  updateLeadMaterialById(
    materialId: string,
    input: Partial<Pick<LeadMaterialInsertInput, "analysis" | "status" | "rawText">>,
  ): Promise<StoredRowRef | null>;
  createLead(input: LeadUpsertInput): Promise<LeadRow>;
  updateLeadById(leadId: string, input: Partial<LeadUpsertInput>): Promise<LeadRow | null>;
  insertMessage(input: MessageInsertInput): Promise<StoredRowRef>;
  getStorageSummary(): Promise<StorageSummary>;
  getRuntimeSettings(): Promise<RuntimeSettings>;
  updateRuntimeSettings(input: Partial<RuntimeSettings>): Promise<RuntimeSettings>;
  getAdminOverview(): Promise<AdminOverview>;
  getAdminAnalytics(period: import("@/lib/admin-analytics").AnalyticsPeriod): Promise<import("@/lib/admin-analytics").AdminAnalytics>;
  getAdminLeads(): Promise<AdminLeadRow[]>;
  getRecentLeadDialogues(limit?: number): Promise<AdminLeadRow[]>;
  getLeadDialogue(leadId: string, limit?: number): Promise<{ lead: LeadRow | null; messages: MessageRow[] }>;
  getActiveLibraryMaterials(category?: string): Promise<LibraryMaterialRow[]>;
  getLibraryMaterialById(materialId: string): Promise<LibraryMaterialRow | null>;
  getActiveLibraryMaterialBySlug(category: string, slug: string): Promise<LibraryMaterialRow | null>;
  getLibraryProgress(userId: string, materialIds: string[]): Promise<LibraryProgressRow[]>;
  upsertLibraryProgress(
    userId: string,
    materialId: string,
    status: LibraryProgressStatus,
  ): Promise<LibraryProgressRow>;
  insertUserEvent(input: UserEventInsertInput): Promise<StoredRowRef>;
  claimPredictionBallSpin(userId: string, result: string): Promise<boolean>;
  completeLibraryMaterial(userId: string, materialId: string): Promise<void>;
  recordUserActivity(userId: string): Promise<void>;
  grantUserReward(userId: string, key: string, metadata: Record<string, unknown>): Promise<boolean>;
  getUserRewards(userId: string): Promise<UserEventRow[]>;
  claimLibraryFollowup(userId: string, dueAt: string, nowIso: string, lastInteractionAt: string): Promise<boolean>;
  hasUserEvent(userId: string, eventName: UserEventName, category?: string | null): Promise<boolean>;
  getRecentUserEvents(userId: string, limit?: number): Promise<UserEventRow[]>;
  getUserLibraryProfile(userId: string): Promise<UserLibraryProfileRow | null>;
  upsertUserLibraryProfile(userId: string, input: UserLibraryProfilePatch): Promise<UserLibraryProfileRow>;
  getDueLibraryFollowupProfiles(nowIso: string, limit?: number): Promise<UserLibraryProfileRow[]>;
}
