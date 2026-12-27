export const directions = ["education", "consulting", "both", "unknown"] as const;
export type Direction = typeof directions[number];

export interface TrafficEvent {
  schemaVersion: 1;
  adapter: string;
  eventId: string;
  identity: { platform: string; externalId: string };
  source: string;
  observedAt: string;
  evidenceUrl: string;
  direction: Direction;
}

export function parseTrafficEvent(input: unknown): TrafficEvent {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_event");
  const x = input as Record<string, unknown>;
  const fields = ["schemaVersion","adapter","eventId","identity","source","observedAt","evidenceUrl","direction"];
  if (Object.keys(x).some(k => !fields.includes(k)) || x.schemaVersion !== 1) throw new Error("invalid_schema");
  function field(v: unknown, max = 256): string {
    if (typeof v !== "string" || !v.trim() || v !== v.trim() || v.length > max || /[\x00-\x1f\x7f]/.test(v)) throw new Error("invalid_field");
    return v;
  }
  const id = x.identity as Record<string, unknown> | undefined;
  if (!id || typeof id !== "object" || Array.isArray(id) || Object.keys(id).some(k => !["platform","externalId"].includes(k))) throw new Error("invalid_identity");
  const observedAt = field(x.observedAt);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(observedAt) || !Number.isFinite(Date.parse(observedAt)) || new Date(observedAt).toISOString() !== observedAt) throw new Error("invalid_timestamp");
  const evidenceUrl = field(x.evidenceUrl, 2048);
  const url = new URL(evidenceUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("invalid_evidence_url");
  if (!directions.includes(x.direction as Direction)) throw new Error("invalid_direction");
  return { schemaVersion: 1, adapter: field(x.adapter), eventId: field(x.eventId), identity: {platform: field(id.platform), externalId: field(id.externalId)}, source: field(x.source), observedAt, evidenceUrl, direction: x.direction as Direction };
}
