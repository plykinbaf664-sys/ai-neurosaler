import "server-only";

import { postgresStorageAdapter } from "@/lib/storage/postgres";
import { localStorageAdapter } from "@/lib/storage/local";
import { supabaseStorageAdapter } from "@/lib/storage/supabase";
import type {
  LeadMaterialInsertInput,
  LeadUpsertInput,
  MessageInsertInput,
  RuntimeSettings,
  StorageAdapter,
} from "@/lib/storage/types";

function getStorageAdapter(): StorageAdapter {
  const driver = process.env.STORAGE_DRIVER?.trim().toLowerCase() || "local";

  if (driver === "local") return localStorageAdapter;
  if (driver === "supabase") return supabaseStorageAdapter;
  if (driver === "postgres") return postgresStorageAdapter;
  throw new Error(`Unsupported STORAGE_DRIVER: ${driver}. Use local, supabase or postgres.`);
}

export const getAdminBroadcast: StorageAdapter["getAdminBroadcast"] = (...args) => getStorageAdapter().getAdminBroadcast(...args);
export const getBroadcastById: StorageAdapter["getBroadcastById"] = (...args) => getStorageAdapter().getBroadcastById(...args);
export const failBroadcast: StorageAdapter["failBroadcast"] = (...args) => getStorageAdapter().failBroadcast(...args);
export const resumeBroadcast: StorageAdapter["resumeBroadcast"] = (...args) => getStorageAdapter().resumeBroadcast(...args);
export const markBroadcastNotified: StorageAdapter["markBroadcastNotified"] = (...args) => getStorageAdapter().markBroadcastNotified(...args);
export const createBroadcast: StorageAdapter["createBroadcast"] = (...args) => getStorageAdapter().createBroadcast(...args);
export const patchBroadcast: StorageAdapter["patchBroadcast"] = (...args) => getStorageAdapter().patchBroadcast(...args);
export const enqueueBroadcast: StorageAdapter["enqueueBroadcast"] = (...args) => getStorageAdapter().enqueueBroadcast(...args);
export const claimBroadcastBatch: StorageAdapter["claimBroadcastBatch"] = (...args) => getStorageAdapter().claimBroadcastBatch(...args);
export const settleBroadcastBatch: StorageAdapter["settleBroadcastBatch"] = (...args) => getStorageAdapter().settleBroadcastBatch(...args);

export function getActiveExpertProfile() {
  return getStorageAdapter().getActiveExpertProfile();
}

export function getActiveExpertOffers(expertProfileId: string) {
  return getStorageAdapter().getActiveExpertOffers(expertProfileId);
}

export function getActiveExpertFaq(expertProfileId: string) {
  return getStorageAdapter().getActiveExpertFaq(expertProfileId);
}

export function getActiveExpertObjections(expertProfileId: string) {
  return getStorageAdapter().getActiveExpertObjections(expertProfileId);
}

export function getLeadByTelegramUserId(telegramUserId: number) {
  return getStorageAdapter().getLeadByTelegramUserId(telegramUserId);
}

export function getLeadById(leadId: string) {
  return getStorageAdapter().getLeadById(leadId);
}

export function getDueGiftFollowupLeads(nowIso: string, limit?: number) {
  return getStorageAdapter().getDueGiftFollowupLeads(nowIso, limit);
}

export function getRecentMessagesByLeadId(leadId: string, limit?: number) {
  return getStorageAdapter().getRecentMessagesByLeadId(leadId, limit);
}

export function getLeadMaterialsCount(leadId: string) {
  return getStorageAdapter().getLeadMaterialsCount(leadId);
}

export function createLeadMaterial(input: LeadMaterialInsertInput) {
  return getStorageAdapter().createLeadMaterial(input);
}

export function updateLeadMaterialById(
  materialId: string,
  input: Partial<Pick<LeadMaterialInsertInput, "analysis" | "status" | "rawText">>,
) {
  return getStorageAdapter().updateLeadMaterialById(materialId, input);
}

export function createLead(input: LeadUpsertInput) {
  return getStorageAdapter().createLead(input);
}

export function updateLeadById(leadId: string, input: Partial<LeadUpsertInput>) {
  return getStorageAdapter().updateLeadById(leadId, input);
}

export function insertMessage(input: MessageInsertInput) {
  return getStorageAdapter().insertMessage(input);
}

export function getStorageSummary() {
  return getStorageAdapter().getStorageSummary();
}

export const getLocalStoreSummary = getStorageSummary;

export function getRuntimeSettings() {
  return getStorageAdapter().getRuntimeSettings();
}

export function updateRuntimeSettings(input: Partial<RuntimeSettings>) {
  return getStorageAdapter().updateRuntimeSettings(input);
}

export function getAdminOverview() {
  return getStorageAdapter().getAdminOverview();
}

export function getAdminAnalytics(period: import("@/lib/admin-analytics").AnalyticsPeriod) {
  return getStorageAdapter().getAdminAnalytics(period);
}

export function getAdminLeads() {
  return getStorageAdapter().getAdminLeads();
}

export function getRecentLeadDialogues(limit?: number) {
  return getStorageAdapter().getRecentLeadDialogues(limit);
}

export function getLeadDialogue(leadId: string, limit?: number) {
  return getStorageAdapter().getLeadDialogue(leadId, limit);
}

export function getActiveLibraryMaterials(category?: string) {
  return getStorageAdapter().getActiveLibraryMaterials(category);
}

export function getLibraryMaterialById(materialId: string) {
  return getStorageAdapter().getLibraryMaterialById(materialId);
}

export function getActiveLibraryMaterialBySlug(category: string, slug: string) {
  return getStorageAdapter().getActiveLibraryMaterialBySlug(category, slug);
}

export function getLibraryProgress(userId: string, materialIds: string[]) {
  return getStorageAdapter().getLibraryProgress(userId, materialIds);
}

export function upsertLibraryProgress(
  userId: string,
  materialId: string,
  status: import("@/lib/storage/types").LibraryProgressStatus,
) {
  return getStorageAdapter().upsertLibraryProgress(userId, materialId, status);
}

export function insertUserEvent(input: import("@/lib/storage/types").UserEventInsertInput) {
  return getStorageAdapter().insertUserEvent(input);
}

export function claimPredictionBallSpin(userId: string, result: string) {
  return getStorageAdapter().claimPredictionBallSpin(userId, result);
}

export function completeLibraryMaterial(userId: string, materialId: string) {
  return getStorageAdapter().completeLibraryMaterial(userId, materialId);
}

export function recordUserActivity(userId: string) {
  return getStorageAdapter().recordUserActivity(userId);
}

export function grantUserReward(userId: string, key: string, metadata: Record<string, unknown> = {}) {
  return getStorageAdapter().grantUserReward(userId, key, metadata);
}

export function getUserRewards(userId: string) {
  return getStorageAdapter().getUserRewards(userId);
}

export function claimLibraryFollowup(userId: string, dueAt: string, nowIso: string, lastInteractionAt: string) {
  return getStorageAdapter().claimLibraryFollowup(userId, dueAt, nowIso, lastInteractionAt);
}

export function hasUserEvent(
  userId: string,
  eventName: import("@/lib/storage/types").UserEventName,
  category?: string | null,
) {
  return getStorageAdapter().hasUserEvent(userId, eventName, category);
}

export function getRecentUserEvents(userId: string, limit?: number) {
  return getStorageAdapter().getRecentUserEvents(userId, limit);
}

export function getUserLibraryProfile(userId: string) {
  return getStorageAdapter().getUserLibraryProfile(userId);
}

export function upsertUserLibraryProfile(
  userId: string,
  input: import("@/lib/storage/types").UserLibraryProfilePatch,
) {
  return getStorageAdapter().upsertUserLibraryProfile(userId, input);
}

export function getDueLibraryFollowupProfiles(nowIso: string, limit?: number) {
  return getStorageAdapter().getDueLibraryFollowupProfiles(nowIso, limit);
}

export const saveAiMap: StorageAdapter["saveAiMap"] = (...args) => getStorageAdapter().saveAiMap(...args);
export const stopAiMapFollowups: StorageAdapter["stopAiMapFollowups"] = (...args) => getStorageAdapter().stopAiMapFollowups(...args);
export const getDueAiMapProfiles: StorageAdapter["getDueAiMapProfiles"] = (...args) => getStorageAdapter().getDueAiMapProfiles(...args);
export const claimAiMapFollowup: StorageAdapter["claimAiMapFollowup"] = (...args) => getStorageAdapter().claimAiMapFollowup(...args);
export const getVisualAsset: StorageAdapter["getVisualAsset"] = (...args) => getStorageAdapter().getVisualAsset(...args);
export const claimVisualAsset: StorageAdapter["claimVisualAsset"] = (...args) => getStorageAdapter().claimVisualAsset(...args);
export const finishVisualAsset: StorageAdapter["finishVisualAsset"] = (...args) => getStorageAdapter().finishVisualAsset(...args);

export type {
  AdminLeadRow,
  AdminOverview,
  ConversationRoute,
  ExpertFaqRow,
  ExpertObjectionRow,
  ExpertOfferRow,
  ExpertProfileRow,
  LeadMaterialInsertInput,
  LeadMaterialRow,
  LeadRow,
  LeadUpsertInput,
  LibraryCategory,
  LibraryMaterialRow,
  LibraryProgressRow,
  LibraryProgressStatus,
  MessageInsertInput,
  MessageRow,
  RuntimeSettings,
  StorageAdapter,
  StorageSummary,
  StoredRowRef,
  UserEventInsertInput,
  UserEventName,
  UserEventRow,
  UserLibraryProfilePatch,
  UserLibraryProfileRow,
} from "@/lib/storage/types";
