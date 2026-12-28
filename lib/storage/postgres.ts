import "server-only";
import { Pool } from "pg";
import { createRelationalAdapter } from "@/lib/storage/relational";
import {
  relations, rpcNames, type Filter, type RelationalQuery, type RelationalRequest, type RequestOptions, type RpcName,
} from "@/lib/storage/relational-query";

export function hasPostgresStorage() {
  return Boolean(process.env.POSTGRES_URL?.trim());
}

export function createPostgresPool(rawUrl: string, max = 4) {
  const url = new URL(rawUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash || !url.hostname || !url.username || !url.pathname.slice(1)) {
    throw new Error("Use an explicit PostgreSQL URL without connection options");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const ca = process.env.POSTGRES_TLS_CA?.trim();
  const pool = new Pool({
    connectionString: rawUrl,
    ssl: loopback && !ca ? false : { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
    max,
    connectionTimeoutMillis: 1800,
    statement_timeout: 5000,
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    options: "-c timezone=UTC -c search_path=pg_catalog,public",
  });
  pool.on("error", error => console.error("Idle PostgreSQL connection failed", (error as Error & { code?: string }).code));
  return pool;
}

let appPool: Pool | undefined;

function getAppPool() {
  const url = process.env.POSTGRES_URL?.trim();
  if (!url) throw new Error("Postgres storage requires POSTGRES_URL.");
  return appPool ??= createPostgresPool(url);
}

function identifier(name: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error("Invalid PostgreSQL identifier");
  return '"' + name + '"';
}

function projection(select = "*") {
  if (select === "*") return "*";
  return select.split(",").map(column => {
    const json = /^([a-z_]+):([a-z_]+)->([a-z_]+)$/.exec(column);
    if (json) {
      const [, alias, field, key] = json;
      return identifier(field) + " -> '" + key + "' as " + identifier(alias);
    }
    return identifier(column);
  }).join(", ");
}

function ordering(order?: string) {
  if (!order) return "";
  return " order by " + order.split(",").map(part => {
    const [column, direction] = part.split(".");
    if (direction !== "asc" && direction !== "desc") throw new Error("Invalid PostgreSQL order");
    return identifier(column) + " " + direction;
  }).join(", ");
}

function decode<T>(json: string | null): T {
  return JSON.parse(json ?? "null", (key, value) => {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new RangeError("PostgreSQL value exceeds the supported integer range: " + key);
    }
    return value;
  }) as T;
}

const jsonFields = new Set(["metadata", "ai_map", "material_feedback", "selected_categories", "opened_topics", "completed_topics", "recommended_material_ids"]);
const jsonArguments = new Set(["p_patch", "p_receipts", "p_state", "p_metadata", "p"]);

const trafficRpcs = [
  "traffic_ingest_v1", "traffic_stop_candidate_v1", "traffic_receive_observations",
  "traffic_read_operations", "traffic_operate", "traffic_process_observation",
  "engagement_read", "engagement_operate",
] as const;

// A PostgreSQL statement runs atomically. SQLSTATE reaches callers unchanged.
export async function callPostgresRpc<T>(
  pool: Pool,
  name: RpcName | typeof trafficRpcs[number],
  args: Record<string, unknown>,
  timeout?: number,
) {
  if (!(rpcNames as readonly string[]).includes(name) && !(trafficRpcs as readonly string[]).includes(name)) {
    throw new Error("Unknown PostgreSQL function");
  }
  const entries = Object.entries(args).filter(([, value]) => value !== undefined);
  const params = entries.map(([key], i) => identifier(key) + " => $" + (i + 1)).join(", ");
  const values = entries.map(([key, value]) => value !== null && jsonArguments.has(key) ? JSON.stringify(value) : value);
  const sql = "select pg_catalog.to_json(public." + identifier(name) + "(" + params + "))::text as value";
  if (!timeout) {
    const result = await pool.query<{ value: string | null }>(sql, values);
    return decode<T>(result.rows[0].value);
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_catalog.set_config('statement_timeout', $1, true)", [String(Math.max(1, timeout))]);
    const result = await client.query<{ value: string | null }>(sql, values);
    const value = decode<T>(result.rows[0].value);
    await client.query("commit");
    return value;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function createPostgresRequest(getPool: () => Pool): RelationalRequest {
  return async <T>(
    resource: Parameters<RelationalRequest>[0],
    query: RelationalQuery = {},
    options: RequestOptions = {},
  ) => {
    if (options.operation === "rpc") {
      return { data: await callPostgresRpc<T>(getPool(), resource as RpcName, options.body ?? {}, options.timeout) };
    }
    return executeRelation<T>(getPool(), resource, query, options);
  };
}

async function executeRelation<T>(
  db: Pick<Pool, "query">,
  resource: string,
  query: RelationalQuery,
  { operation, body = {}, returnRows }: RequestOptions,
) {
  if (!(relations as readonly string[]).includes(resource)) throw new Error("Unknown PostgreSQL relation");
  const table = "public." + identifier(resource);
  const values: unknown[] = [];
  const bind = (value: unknown) => "$" + values.push(value);

  function condition(column: string, filter: Filter) {
    const field = identifier(column);
    switch (filter.operator) {
      case "isNull": return field + " is null";
      case "in": return field + " = any(" + bind(filter.value) + ")";
      case "ilike": return field + " ilike " + bind(String(filter.value).replaceAll("*", "%"));
      case "eq": return field + " = " + bind(filter.value);
      case "lte": return field + " <= " + bind(filter.value);
      case "gte": return field + " >= " + bind(filter.value);
    }
  }

  const { select, order, conflict, limit, offset, or, ...filters } = query;
  const predicates = Object.entries(filters)
    .filter((entry): entry is [string, Filter] => entry[1] !== undefined && typeof entry[1] === "object" && "operator" in entry[1])
    .map(([column, filter]) => condition(column, filter));
  if (or) {
    const alternatives = Object.entries(or).flatMap(([column, clauses]) =>
      (Array.isArray(clauses) ? clauses : [clauses]).map(filter => condition(column, filter)));
    predicates.push("(" + alternatives.join(" or ") + ")");
  }
  const where = predicates.length ? " where " + predicates.join(" and ") : "";
  const entries = Object.entries(body).filter(([, value]) => value !== undefined);
  const stored = (key: string, value: unknown) => bind(value !== null && jsonFields.has(key) ? JSON.stringify(value) : value);
  const columns = entries.map(([key]) => identifier(key));
  let sql: string;

  switch (operation) {
    case "count": {
      const result = await db.query<{ count: string }>("select count(*) from " + table + where, values);
      const count = Number(result.rows[0].count);
      if (!Number.isSafeInteger(count)) throw new RangeError("PostgreSQL count exceeds the supported integer range");
      return { data: undefined as T, count };
    }
    case "delete":
      if (!where) throw new Error("PostgreSQL delete requires a predicate");
      sql = "delete from " + table + where;
      break;
    case "insert":
      sql = "insert into " + table + (columns.length
        ? " (" + columns.join(", ") + ") values (" + entries.map(([key, value]) => stored(key, value)).join(", ") + ")"
        : " default values");
      if (conflict) {
        const assignments = columns.map(column => column + " = excluded." + column);
        sql += " on conflict (" + conflict.split(",").map(identifier).join(", ") + ") do update set " + assignments.join(", ");
      }
      break;
    case "update":
      if (!where) throw new Error("PostgreSQL update requires a predicate");
      if (!entries.length) return { data: (returnRows ? [] : undefined) as T };
      sql = "update " + table + " set " + entries.map(([key, value]) => identifier(key) + " = " + stored(key, value)).join(", ") + where;
      break;
    default:
      sql = "select " + projection(select) + " from " + table + where + ordering(order);
      if (limit !== undefined) sql += " limit " + bind(limit);
      if (offset !== undefined) sql += " offset " + bind(offset);
      break;
  }

  if (!operation) {
    sql = "select pg_catalog.row_to_json(result)::text as value from (" + sql + ") as result";
  } else if (returnRows) {
    sql = "with result as (" + sql + " returning " + projection(select) + ") select pg_catalog.row_to_json(result)::text as value from result";
  } else {
    await db.query(sql, values);
    return { data: undefined as T };
  }
  const result = await db.query<{ value: string }>(sql, values);
  return { data: result.rows.map(row => decode(row.value)) as T };
}

export const postgresRequest = createPostgresRequest(getAppPool);
export const postgresStorageAdapter = createRelationalAdapter("postgres", postgresRequest);
