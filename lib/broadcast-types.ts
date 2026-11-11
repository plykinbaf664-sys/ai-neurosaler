export type BroadcastStatus = "pending" | "processing" | "completed" | "failed" | "cancelled";
export type BroadcastDraftStatus = "input" | "preparing" | "preview" | "editing";
export type Broadcast = {
  id: string; admin_id: number; chat_id: number; revision: number; status: BroadcastStatus;
  draft_status: BroadcastDraftStatus | null;
  cursor: number; created_at: string; started_at: string | null; finished_at: string | null;
  last_error: string | null;
  notified_at: string | null;
  text: string; photo_file_id: string | null; updated_at: string;
  sent: number; failed: number; total: number;
  lock_token: string | null; lock_until: string | null; next_attempt_at: string;
};
export type BroadcastPatch = { status: BroadcastDraftStatus | "cancelled" } & Partial<Pick<Broadcast, "text" | "photo_file_id">>;
export type BroadcastRecipient = { user_id: string; chat_id: number; status: "pending" | "processing" | "sent" | "failed"; photo_sent: boolean };
export type BroadcastBatch = { job: Broadcast; recipients: BroadcastRecipient[] };
export type BroadcastReceipt = { user_id: string; status: "processing" | "sent" | "failed" | "pending"; blocked?: boolean; photo_sent?: boolean };
export interface BroadcastStorage {
  getAdminBroadcast(adminId: number): Promise<Broadcast | null>;
  getBroadcastById(id: string): Promise<Broadcast | null>;
  failBroadcast(id: string, reason: string): Promise<Broadcast | null>;
  resumeBroadcast(id: string): Promise<Broadcast | null>;
  markBroadcastNotified(id: string): Promise<void>;
  createBroadcast(adminId: number, chatId: number): Promise<Broadcast>;
  patchBroadcast(id: string, revision: number, patch: BroadcastPatch): Promise<Broadcast | null>;
  enqueueBroadcast(id: string, revision: number, excludedIds: number[]): Promise<Broadcast | null>;
  claimBroadcastBatch(token: string, nowIso: string, jobId?: string): Promise<BroadcastBatch | null>;
  settleBroadcastBatch(id: string, token: string, receipts: BroadcastReceipt[], release: boolean, retryAt: string): Promise<Broadcast | null>;
}
