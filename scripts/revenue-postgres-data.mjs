import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

export const tables = [
  "expert_profile", "expert_offers", "expert_faq", "expert_objections", "leads", "messages",
  "lead_materials", "library_materials", "library_progress", "user_events", "user_library_profiles",
  "runtime_settings", "telegram_visual_assets", "broadcast_jobs", "broadcast_recipients",
  "telegram_delivery_blocks", "threads_agent_invoices", "threads_agent_checkout_preferences",
  "threads_agent_charges", "traffic_candidates", "traffic_identities", "traffic_events", "traffic_jobs",
  "traffic_credentials", "traffic_observations", "traffic_subject_keys", "traffic_exceptions",
  "traffic_qualifications", "traffic_commands", "traffic_preparations",
  "engagement_cases", "engagement_journal",
  "engagement_followups", "engagement_replies", "engagement_dialogues",
];

const seeds = new Set(["expert_profile", "expert_offers", "expert_faq", "expert_objections", "library_materials", "runtime_settings"]);
const inventorySizes = [
  tables.indexOf("traffic_candidates"), tables.indexOf("traffic_credentials"),
  tables.indexOf("engagement_cases"), tables.indexOf("engagement_followups"),
  tables.indexOf("engagement_dialogues"), tables.length,
];
const pageSize = 200;
const tableName = name => "public." + name;

export async function assertOffline(client, application) {
  const owner = application + "_migrator";
  const roles = application === "neuroseller" ? ["neuroseller_app", "traffic_app"] : ["tg_secretary_app"];
  const { rows: [status] } = await client.query(`
    select current_user = $1 as owner,
      current_database()::text in ($2::text, $2::text || '_rehearsal') as expected_database,
      not exists (
        select from unnest($3::text[]) as role
        where has_database_privilege(role, current_database(), 'CONNECT')
      ) as offline,
      not exists (
        select from pg_stat_activity where datname = current_database()
          and pid <> pg_backend_pid() and usename = any($3)
      ) as disconnected
  `, [owner, application, roles]);
  if (!status.owner || !status.expected_database || !status.offline || !status.disconnected) {
    throw new Error("Target must be the designated database with runtime roles disconnected and CONNECT revoked");
  }
}

async function columnShape(client, name) {
  const { rows } = await client.query(`
    select attname, format_type(atttypid, atttypmod) as type, attnotnull, attgenerated, attidentity
      from pg_attribute where attrelid = to_regclass($1) and attnum > 0 and not attisdropped
      order by attnum
  `, [tableName(name)]);
  return rows;
}

async function readTable(client, name, onRow = async () => {}) {
  const hash = createHash("sha256");
  let count = 0;
  await client.query(`declare revenue_snapshot cursor for
    select to_jsonb(t)::text as data from ${tableName(name)} t
    order by (to_jsonb(t)::text) collate "C"`);
  try {
    for (;;) {
      const { rows } = await client.query("fetch " + pageSize + " from revenue_snapshot");
      if (!rows.length) break;
      for (const { data } of rows) {
        hash.update(data + "\n");
        count++;
        await onRow(data);
      }
    }
  } finally {
    await client.query("close revenue_snapshot").catch(() => {});
  }
  return { count, sha256: hash.digest("hex") };
}

function sameTable(actual, expected) {
  return expected?.count === actual.count && expected?.sha256 === actual.sha256;
}

async function transaction(client, options, action) {
  await client.query("begin " + options);
  try {
    await client.query("set local timezone = 'UTC'");
    await client.query("set local search_path = pg_catalog, public");
    const result = await action();
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

async function tableInventory(client) {
  const { rows } = await client.query(`
    select c.relname as tablename from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p', 'f')
  `);
  const names = new Set(rows.map(row => row.tablename));
  names.delete("neuroseller_schema_migrations");
  const unknownTables = [...names].filter(name => !tables.includes(name)).sort();
  if (unknownTables.length) {
    throw new Error("Unrecognized public source tables: " + unknownTables.join(", "));
  }
  const snapshotTables = tables.slice(0, names.size);
  if (!inventorySizes.includes(snapshotTables.length) || !snapshotTables.every(name => names.has(name))) {
    throw new Error("Source schema does not match the NeuroSeller table allowlist");
  }
  return snapshotTables;
}

export async function exportData(client, write) {
  return transaction(client, "isolation level repeatable read read only", async () => {
    const snapshotTables = await tableInventory(client);
    const { rows: [sequences] } = await client.query("select exists (select from pg_sequences where schemaname = 'public') as present");
    if (sequences.present) throw new Error("Source contains sequences that require a migration inventory update");
    const manifest = {};
    await write(JSON.stringify({ version: 1, tables: snapshotTables }));
    for (const name of snapshotTables) {
      const columns = await columnShape(client, name);
      await write(JSON.stringify({ name, columns }));
      manifest[name] = await readTable(client, name, row => write("R" + row));
      await write(JSON.stringify({ result: manifest[name] }));
    }
    return manifest;
  });
}

async function assertSeedOnly(client, targetTables) {
  for (const name of targetTables) {
    if (seeds.has(name)) continue;
    const { rows: [status] } = await client.query("select exists (select from " + tableName(name) + ") as populated");
    if (status.populated) throw new Error("Import target already contains business data in " + name);
  }
}

export async function consumeData(client, stream, restoring, confirmStream) {
  const options = restoring ? "isolation level serializable" : "isolation level repeatable read read only";
  return transaction(client, options, async () => {
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      const cursor = lines[Symbol.asyncIterator]();
      const next = async () => {
        const current = await cursor.next();
        if (current.done) throw new Error("Truncated snapshot");
        return current.value;
      };
      const header = JSON.parse(await next());
      const snapshotTables = header.tables;
      if (header.version !== 1 || !Array.isArray(snapshotTables) ||
        !inventorySizes.includes(snapshotTables.length) ||
        !snapshotTables.every((name, index) => name === tables[index])) {
        throw new Error("Unexpected snapshot inventory");
      }
      const targetTables = await tableInventory(client);
      if (snapshotTables.length > targetTables.length) throw new Error("Target schema predates the snapshot inventory");
      if (restoring) {
        await assertOffline(client, "neuroseller");
        await client.query("lock table " + targetTables.map(tableName).join(", ") + " in access exclusive mode");
        await assertSeedOnly(client, targetTables);
        // Keep the native schema, replace the seed from the complete source snapshot, and preserve the source UUIDs.
        await client.query("truncate " + targetTables.map(tableName).join(", "));
      }
      const manifest = {};
      for (const name of snapshotTables) {
        const shape = JSON.parse(await next());
        if (shape.name !== name || JSON.stringify(shape.columns) !== JSON.stringify(await columnShape(client, name))) {
          throw new Error("Schema mismatch for " + name);
        }
        const hash = createHash("sha256");
        let count = 0;
        let batch = [];
        const flush = async () => {
          if (!restoring || !batch.length) return;
          // Forward PostgreSQL's JSON text directly to keep bigint and timestamps exact.
          await client.query(`insert into ${tableName(name)} select *
            from jsonb_populate_recordset(null::${tableName(name)}, $1::jsonb)`, ["[" + batch.join(",") + "]"]);
          batch = [];
        };
        for (;;) {
          const line = await next();
          if (!line.startsWith("R")) {
            const { result } = JSON.parse(line);
            const exported = { count, sha256: hash.digest("hex") };
            if (!sameTable(exported, result)) throw new Error("Snapshot digest mismatch in " + name);
            await flush();
            manifest[name] = await readTable(client, name);
            if (!sameTable(manifest[name], result)) throw new Error("Target digest mismatch in " + name);
            break;
          }
          const row = line.slice(1);
          hash.update(row + "\n");
          count++;
          if (restoring) {
            batch.push(row);
            if (batch.length >= pageSize) await flush();
          }
        }
      }
      for (const name of targetTables.slice(snapshotTables.length)) {
        manifest[name] = await readTable(client, name);
        if (manifest[name].count !== 0) throw new Error("Target has rows absent from this snapshot in " + name);
      }
      if (!(await cursor.next()).done) throw new Error("Snapshot has trailing content");
      await confirmStream();
      return manifest;
    } finally {
      lines.close();
    }
  });
}
