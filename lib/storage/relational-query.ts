export const relations = [
  "broadcast_jobs", "expert_profile", "expert_offers", "expert_faq", "expert_objections",
  "leads", "messages", "lead_materials", "runtime_settings", "library_materials",
  "library_progress", "user_events", "user_library_profiles", "telegram_visual_assets",
] as const;

export const rpcNames = [
  "mark_broadcast_notified", "fail_broadcast", "resume_broadcast", "create_broadcast",
  "patch_broadcast", "enqueue_broadcast", "claim_broadcast_batch", "settle_broadcast_batch",
  "save_ai_map", "stop_ai_map_followups", "claim_ai_map_followup", "claim_visual_asset",
  "claim_prediction_ball_spin", "record_user_activity", "complete_library_material",
  "grant_user_reward", "claim_library_followup", "threads_agent_commerce",
] as const;

export type Relation = typeof relations[number];
export type RpcName = typeof rpcNames[number];
type Operand = string | number | boolean;
export type Filter =
  | { operator: "eq" | "lte" | "gte" | "ilike"; value: Operand }
  | { operator: "in"; value: readonly Operand[] }
  | { operator: "isNull"; value?: undefined };

export function filter(operator: "isNull"): Filter;
export function filter(operator: "in", value: readonly Operand[]): Filter;
export function filter(operator: "eq" | "lte" | "gte" | "ilike", value: Operand): Filter;
export function filter(operator: Filter["operator"], value?: Operand | readonly Operand[]): Filter {
  return { operator, value } as Filter;
}

export type RelationalQuery = {
  select?: string;
  order?: string;
  conflict?: string;
  limit?: number;
  offset?: number;
  or?: Record<string, Filter | Filter[]>;
  [column: string]: string | number | Filter | Record<string, Filter | Filter[]> | undefined;
};

export type RequestOptions = {
  operation?: "count" | "insert" | "update" | "delete" | "rpc";
  body?: Record<string, unknown>;
  returnRows?: boolean;
  timeout?: number;
};

export type RelationalRequest = <T>(
  resource: Relation | RpcName,
  query?: RelationalQuery,
  options?: RequestOptions,
) => Promise<{ data: T; count?: number }>;
