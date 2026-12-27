import "server-only";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ThreadsAgentCommerceInput, ThreadsAgentCommerceResult } from "@/lib/storage/commerce-types";
import { hasPostgresStorage, postgresRequest } from "@/lib/storage/postgres";
import { hasSupabaseStorage, readSupabaseThreadsAgentAsset, supabaseRequest } from "@/lib/storage/supabase";

function commerceDriver() {
  const driver = process.env.STORAGE_DRIVER?.trim().toLowerCase();
  if (driver === "postgres" && hasPostgresStorage()) return "postgres";
  if (driver === "supabase" && hasSupabaseStorage()) return "supabase";
  return null;
}

export function hasDurableCommerce() {
  return commerceDriver() !== null;
}

export async function threadsAgentCommerce(input: ThreadsAgentCommerceInput) {
  const driver = commerceDriver();
  if (!driver) throw new Error("Threads Agent ledger unavailable");
  const request = driver === "postgres" ? postgresRequest : supabaseRequest;
  const { data } = await request<ThreadsAgentCommerceResult | null>("threads_agent_commerce", {}, {
    operation: "rpc", body: input, timeout: 2400,
  });
  return data;
}

function isWithin(directory: string, path: string) {
  const difference = relative(directory, path);
  return !isAbsolute(difference) && difference !== ".." && !difference.startsWith(".." + sep);
}

async function readPrivateThreadsAgentAsset() {
  if (commerceDriver() !== "postgres") {
    return process.env.VERCEL || process.env.NODE_ENV === "production"
      ? readSupabaseThreadsAgentAsset()
      : readFile(join(process.cwd(), ".private", "threads-agent", "threads-agent.html"));
  }
  const directory = process.env.POSTGRES_PRIVATE_ASSET_DIR?.trim();
  if (!directory || !isAbsolute(directory)) throw new Error("Private Threads Agent directory must be absolute");
  const root = await realpath(directory);
  const path = await realpath(join(root, "threads-agent.html"));
  if (!isWithin(root, path)) throw new Error("Threads Agent asset escaped its private directory");
  const publicDirectory = await realpath(resolve("public")).catch(error => {
    if (error.code === "ENOENT") return resolve("public");
    throw error;
  });
  if (isWithin(publicDirectory, path)) {
    throw new Error("Threads Agent asset must be outside public");
  }
  return readFile(path);
}


export async function readVerifiedThreadsAgentAsset(expectedSha256: string) {
  const bytes = await readPrivateThreadsAgentAsset();
  if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) {
    throw new Error("Threads Agent asset checksum mismatch");
  }
  return bytes;
}
