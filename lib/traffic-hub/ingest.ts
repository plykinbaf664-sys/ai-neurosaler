import { parseTrafficEvent } from "@/lib/traffic-hub/types";
export interface IngestResult { candidateId: string; replayed: boolean }
export async function ingestTrafficEvent(input: unknown, rpc: (event: ReturnType<typeof parseTrafficEvent>) => Promise<unknown>): Promise<IngestResult> {
 const event = parseTrafficEvent(input);
 const result = await rpc(event);
 if (!result || typeof result !== "object") throw new Error("invalid_storage_result");
 const r = result as Record<string, unknown>;
 if (typeof r.candidateId !== "string" || !r.candidateId || typeof r.replayed !== "boolean") throw new Error("invalid_storage_result");
 return {candidateId:r.candidateId,replayed:r.replayed};
}
