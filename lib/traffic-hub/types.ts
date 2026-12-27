import { isIP } from "node:net";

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

const eventKeys = ["schemaVersion", "adapter", "eventId", "identity", "source", "observedAt", "evidenceUrl", "direction"];
const identityKeys = ["platform", "externalId"];
const utcTimestamp = /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;
const httpsUrl = /^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(?:\/.*)?$/i;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const numericHostLabel = /^(?:[0-9]+|0x[0-9a-f]*)$/i;

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.prototype.propertyIsEnumerable.call(value, key));
}

function field(value: unknown, max = 256): string {
  if (typeof value !== "string" || !value || value.length > max || value !== value.trim()
    // PostgreSQL text cannot represent U+0000 or isolated UTF-16 surrogates.
    || !value.isWellFormed() || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
    throw new Error("invalid_field");
  }
  return value;
}

function isEvidenceUrl(value: string): boolean {
  if (/[\s\\?#<>"{}|^\u0060]/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) return false;
  const match = httpsUrl.exec(value);
  if (!match) return false;

  const [, host, port] = match;
  if (port !== undefined && Number(port) > 65535) return false;
  if (host.startsWith("[")) return isIP(host.slice(1, -1)) === 6;

  const hostname = host.endsWith(".") ? host.slice(0, -1) : host;
  const labels = hostname.split(".");
  if (numericHostLabel.test(labels[labels.length - 1])) return isIP(hostname) === 4;
  return hostname.length <= 253 && labels.every(label => dnsLabel.test(label));
}

export function parseTrafficEvent(input: unknown): TrafficEvent {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_event");
  if (!hasExactKeys(input, eventKeys) || input.schemaVersion !== 1) throw new Error("invalid_schema");
  if (!hasExactKeys(input.identity, identityKeys)) throw new Error("invalid_identity");

  const observedAt = field(input.observedAt);
  if (!utcTimestamp.test(observedAt) || !Number.isFinite(Date.parse(observedAt))
    || new Date(observedAt).toISOString() !== observedAt) {
    throw new Error("invalid_timestamp");
  }

  const evidenceUrl = field(input.evidenceUrl, 2048);
  if (!isEvidenceUrl(evidenceUrl)) throw new Error("invalid_evidence_url");
  const direction = directions.find(value => value === input.direction);
  if (!direction) throw new Error("invalid_direction");

  return {
    schemaVersion: 1,
    adapter: field(input.adapter),
    eventId: field(input.eventId),
    identity: { platform: field(input.identity.platform), externalId: field(input.identity.externalId) },
    source: field(input.source),
    observedAt,
    evidenceUrl,
    direction,
  };
}
