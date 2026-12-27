export type ThreadsAgentCommerceResult = {
  busy?: boolean;
  accepted?: boolean;
  purchase_id?: string | null;
  pending?: boolean;
  invoice_id?: string;
  approved?: boolean;
  telegram_user_id?: number;
  charge_id?: string;
  provider?: "stars" | "tribute";
  tribute_purchase_id?: number;
  amount?: number;
  refunded?: boolean;
  awaiting_start?: boolean;
};

export type ThreadsAgentCommerceInput = {
  p_action: "lookup" | "accept_terms" | "issue" | "approve" | "settle" | "observe_refund"
    | "settle_tribute" | "observe_tribute_refund"
    | "claim_delivery" | "claim_resend" | "finish_delivery" | "claim_notice" | "finish_notice"
    | "claim_refund" | "finish_refund";
  p_bot_scope: string;
  p_telegram_user_id?: number;
  p_invoice_id?: string;
  p_amount?: number;
  p_terms_key?: string;
  p_terms_version?: string;
  p_terms_url?: string;
  p_pre_checkout_id?: string;
  p_charge_id?: string;
  p_tribute_purchase_id?: number;
  p_tribute_transaction_id?: number;
  p_tribute_product_id?: number;
  p_provider?: "stars" | "tribute";
  p_purchase_id?: string;
  p_claim?: string;
  p_success?: boolean;
};
