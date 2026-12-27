// Use explicit DSNs and age identities supplied by the operator. No environment file is loaded.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertOffline, consumeData, exportData, tables } from "./revenue-postgres-data.mjs";

const [command, file, ...args] = process.argv.slice(2);
const tools = new URL("../postgres/", import.meta.url);
const dbs = new Set(["neuroseller", "tg_secretary"]);
const applications = {
  neuroseller: "neuroseller-acl.sql",
  tg_secretary: "tg-secretary-acl.sql",
};

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing " + name);
  return value;
}

function database(name) {
  const raw = required(name);
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.search || !url.hostname || !url.username || !url.pathname.slice(1)) {
    throw new Error("Use an explicit PostgreSQL URL without connection options");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const ca = process.env.REVENUE_PG_SSLROOTCERT;
  const ssl = local && !ca ? false : { rejectUnauthorized: true };
  const env = {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: url.port || "5432",
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGSSLMODE: ssl ? "verify-full" : "disable",
    PGCONNECT_TIMEOUT: "5",
    ...(ca ? { PGSSLROOTCERT: ca } : {}),
  };
  return { raw, ssl, ca, env };
}

function tool(name, args, env = {}) {
  const pgTools = ["pg_dump", "pg_restore", "psql"].includes(name) ? process.env.REVENUE_PG_BIN : process.env.REVENUE_AGE_BIN;
  const bin = pgTools ? join(pgTools, name + (process.platform === "win32" ? ".exe" : "")) : name;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^PG[A-Z_]+$/i.test(key) && !/^REVENUE_(?:SOURCE|TARGET|BACKUP)_URL$/i.test(key)));
  const child = spawn(bin, args, { env: { ...clean, ...env }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  child.stdin.on("error", () => {});
  const done = once(child, "close").then(([code]) => {
    if (code !== 0) throw new Error(name + " exited with status " + code);
  });
  // Streams and child status are awaited together by the caller.
  done.catch(() => {});
  return { child, done };
}

async function connect(config, action) {
  const ssl = config.ca ? { rejectUnauthorized: true, ca: await readFile(config.ca, "utf8") } : config.ssl;
  const client = new pg.Client({ connectionString: config.raw, ssl, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    return await action(client);
  } finally {
    await client.end();
  }
}

async function digest(path) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest("hex");
}

async function encrypt(path, source) {
  const age = tool("age", ["--encrypt", "--recipients-file", required("REVENUE_AGE_RECIPIENTS")]);
  let output;
  try {
    output = createWriteStream(path, { flags: "wx", mode: 0o600 });
    const opened = once(output, "open");
    const completion = pipeline(age.child.stdout, output);
    completion.catch(() => {});
    await opened;
    try {
      await Promise.all([source(age.child.stdin), age.done, completion]);
    } catch (error) {
      age.child.kill();
      await completion.catch(() => {});
      await rm(path, { force: true });
      throw error;
    }
  } finally {
    if (!age.child.killed && age.child.exitCode === null) age.child.kill();
    output?.destroy();
  }
}

function decrypt(path) {
  const age = tool("age", ["--decrypt", "--identity", required("REVENUE_AGE_IDENTITY"), path]);
  age.child.stdin.end();
  return age;
}

async function withDecrypted(action) {
  const age = decrypt(file);
  try {
    return await action(age.child.stdout, () => age.done);
  } finally {
    if (age.child.exitCode === null) age.child.kill();
  }
}

async function writeManifest(path, manifest) {
  await writeFile(path + ".json", JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

async function verifyManifest(path) {
  const manifest = JSON.parse(await readFile(path + ".json", "utf8"));
  if (manifest.version !== 1 || manifest.sha256 !== await digest(path)) throw new Error("Archive checksum mismatch");
  return manifest;
}

async function assertMissing(path) {
  try {
    await access(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("Output already exists");
}

async function assertCompleteBackup(client, role, sourceOnly = false) {
  const { rows } = await client.query(`
    select c.oid::regclass::text as relation
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relrowsecurity
      and (not $2::boolean or (c.relname = any($3::text[]) and row_security_active(c.oid)))
      and not exists (
        select from pg_policy p where p.polrelid = c.oid and p.polname = 'native_backup_read'
          and p.polcmd = 'r' and p.polpermissive and p.polroles = array[(select oid from pg_roles where rolname = $1)]
          and pg_get_expr(p.polqual, p.polrelid) = 'true'
      )
      union all
      select c.oid::regclass::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relrowsecurity
      and (not $2::boolean or (c.relname = any($3::text[]) and row_security_active(c.oid)))
      and exists (select from pg_policy p where p.polrelid = c.oid and not p.polpermissive
        and p.polcmd in ('*','r') and (0 = any(p.polroles) or (select oid from pg_roles where rolname = $1) = any(p.polroles)))
  `, [role, sourceOnly, tables]);
  if (rows.length) throw new Error("Backup role does not have a complete RLS read policy");
}

async function backup(application) {
  const config = database("REVENUE_BACKUP_URL");
  if (config.env.PGDATABASE !== application || config.env.PGUSER !== application + "_backup") {
    throw new Error("Backup must use the application's dedicated backup role");
  }
  const asset = process.env.REVENUE_ASSET_MANIFEST;
  const assetManifest = asset ? JSON.parse(await readFile(asset, "utf8")) : null;
  if (assetManifest && (!/^[a-f0-9]{64}$/.test(assetManifest.contentSha256) || assetManifest.type !== "private-html")) {
    throw new Error("Invalid private HTML manifest");
  }
  await assertMissing(file + ".json");
  await connect(config, async client => {
    await client.query("begin isolation level repeatable read read only");
    try {
      await assertCompleteBackup(client, config.env.PGUSER);
      const { rows: [schemas] } = await client.query(`
        select exists (
          select from pg_namespace where left(nspname, 3) <> 'pg_'
            and nspname <> 'information_schema' and not (nspname = any($1::text[]))
        ) or exists (
          select from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'extensions' and c.relkind in ('r','v','m','p','S','f')
        ) as unexpected
      `, [application === "neuroseller" ? ["public", "extensions"] : ["public"]]);
      if (schemas.unexpected) throw new Error("Unexpected schema objects outside the backup inventory");
      const { rows: [server] } = await client.query("select current_setting('server_version') as version, pg_export_snapshot() as snapshot");
      const migrationQuery = application === "neuroseller"
        ? "select max(version)::text as version from public.neuroseller_schema_migrations"
        : "select string_agg(version_num, ',' order by version_num) as version from public.alembic_version";
      const { rows: [migration] } = await client.query(migrationQuery);
      if (!migration.version) throw new Error("Missing schema migration version");
      await encrypt(file, async destination => {
        const dump = tool("pg_dump", ["--format=custom", "--enable-row-security", "--no-owner", "--no-privileges",
          "--snapshot=" + server.snapshot], config.env);
        dump.child.stdin.end();
        await Promise.all([pipeline(dump.child.stdout, destination), dump.done]);
      });
      await writeManifest(file, {
        version: 1, type: "logical-backup", application, postgres: server.version, migration: migration.version,
        sha256: await digest(file), privateAssetSha256: assetManifest?.contentSha256 ?? null,
      });
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }
  });
}

async function restore(application) {
  const manifest = await verifyManifest(file);
  if (manifest.application !== application || manifest.type !== "logical-backup") throw new Error("Wrong backup");
  const config = database("REVENUE_TARGET_URL");
  await connect(config, async client => {
    await assertOffline(client, application);
    const { rows: [state] } = await client.query(`
      select exists (
        select from pg_namespace where left(nspname, 3) <> 'pg_' and nspname not in ('information_schema', 'public')
      ) or exists (
        select from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'
      ) or exists (
        select from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
      ) as populated
    `);
    if (state.populated) throw new Error("Restore target must be empty");
  });
  // Verify the encrypted stream fully before issuing SQL.
  await withDecrypted(async (source, completed) => {
    for await (const chunk of source) void chunk;
    await completed();
  });
  await withDecrypted(async (source, completed) => {
    const loader = tool("pg_restore", ["--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges",
      "--dbname=" + config.env.PGDATABASE], config.env);
    loader.child.stdout.resume();
    await Promise.all([pipeline(source, loader.child.stdin), loader.done, completed()]);
  });
  const acl = tool("psql", ["-X", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file",
    fileURLToPath(new URL(applications[application], tools))], config.env);
  acl.child.stdin.end();
  acl.child.stdout.resume();
  await acl.done;
  console.log(JSON.stringify({ restored: application, migration: manifest.migration }));
}

async function privateAsset(copyOut) {
  const [html, checksum] = args;
  if (!html || !/^[a-f0-9]{64}$/.test(checksum ?? "")) throw new Error("Supply the protected HTML path and expected SHA-256");
  if (copyOut) {
    await assertMissing(file + ".json");
    const hash = createHash("sha256");
    const fingerprint = new Transform({
      transform(chunk, encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await encrypt(file, async destination => {
      await pipeline(createReadStream(html), fingerprint, destination);
      if (hash.digest("hex") !== checksum) throw new Error("Private HTML checksum mismatch");
    });
    await writeManifest(file, { version: 1, type: "private-html", sha256: await digest(file), contentSha256: checksum });
  } else {
    const manifest = await verifyManifest(file);
    if (manifest.type !== "private-html" || manifest.contentSha256 !== checksum) throw new Error("Wrong protected HTML archive");
    const bytes = await withDecrypted(async (source, completed) => {
      const chunks = [];
      let size = 0;
      for await (const chunk of source) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw new Error("Protected HTML exceeds the supported size");
        chunks.push(chunk);
      }
      await completed();
      return Buffer.concat(chunks);
    });
    if (createHash("sha256").update(bytes).digest("hex") !== checksum) throw new Error("Private HTML checksum mismatch");
    await writeFile(html, bytes, { flag: "wx", mode: 0o600 });
  }
}

async function main() {
  if (!file) throw new Error("Usage: node scripts/revenue-postgres.mjs <export|import|reconcile|backup|restore|backup-asset|restore-asset> <archive> [application or HTML path and SHA-256]");
  if (command === "backup-asset" || command === "restore-asset") return privateAsset(command === "backup-asset");
  if (command === "backup" || command === "restore") {
    const [application] = args;
    if (!dbs.has(application)) throw new Error("Choose neuroseller or tg_secretary");
    return command === "backup" ? backup(application) : restore(application);
  }
  if (command === "export") {
    await assertMissing(file + ".json");
    const config = database("REVENUE_SOURCE_URL");
    const manifest = await connect(config, async client => {
      await assertCompleteBackup(client, config.env.PGUSER, true);
      let manifest;
      await encrypt(file, async destination => {
        manifest = await exportData(client, async line => {
          if (!destination.write(line + "\n")) await once(destination, "drain");
        });
        destination.end();
      });
      return manifest;
    });
    await writeManifest(file, { version: 1, type: "data-snapshot", sha256: await digest(file), tables: manifest });
    console.log(JSON.stringify(manifest));
    return;
  }
  if (command === "import" || command === "reconcile") {
    if ((await verifyManifest(file)).type !== "data-snapshot") throw new Error("Wrong migration archive");
    const manifest = await connect(database("REVENUE_TARGET_URL"), client =>
      withDecrypted((source, completed) => consumeData(client, source, command === "import", completed)));
    console.log(JSON.stringify(manifest));
    return;
  }
  throw new Error("Unknown command");
}

try {
  await main();
} catch (error) {
  // PostgreSQL errors may include row values. Report SQLSTATE without row details.
  console.error(error.severity ? "PostgreSQL operation failed (" + error.code + ")" : error.message);
  process.exitCode = 1;
}
