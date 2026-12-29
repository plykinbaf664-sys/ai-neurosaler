// Cross-repository fixture. Only the disposable Revenue PostgreSQL runner calls this.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, resolve } from "node:path";
import pg from "pg";

const endpoint = "/api/traffic/v1/engagement";
const credential = () => "th1_" + randomBytes(32).toString("base64url");

function loopbackDsn(value, database, expectedUser) {
  const url = new URL(value);
  assert.equal(url.protocol, "postgres:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/" + database);
  assert.equal(url.username, expectedUser);
  assert.match(url.port, /^[1-9][0-9]{3,4}$/);
  assert.ok(url.password);
  return url;
}

function pythonDsn(url, tlsRoot) {
  const result = new URL(url);
  if (tlsRoot) {
    result.searchParams.set("sslmode", "verify-full");
    result.searchParams.set("sslrootcert", tlsRoot);
  } else {
    result.searchParams.set("sslmode", "disable");
  }
  return result.href.replace(/^postgres:/, "postgresql+psycopg:");
}

async function python(executable, directory, args, extra) {
  const keys = /^(appdata|comspec|lang|localappdata|path|programdata|systemroot|temp|tmp|userprofile|windir)$/i;
  const system = Object.fromEntries(Object.entries(process.env).filter(([name]) => keys.test(name)));
  const worker = spawn(executable, ["-B", ...args], {
    cwd: directory, stdio: "inherit", windowsHide: true, signal: AbortSignal.timeout(150_000),
    env: { ...system, PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1", PYTHONUTF8: "1", ...extra },
  });
  const [status] = await once(worker, "exit");
  assert.equal(status, 0, "synthetic TG Secretary step failed");
}

async function engage(request, response, origin, handler) {
  const url = new URL(request.url, origin);
  if (url.origin !== origin || url.pathname !== endpoint || !["GET", "POST"].includes(request.method)) {
    response.writeHead(404).end();
    return;
  }
  const chunks = [];
  let bytes = 0;
  if (request.method === "POST") {
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 128 * 1024) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
  }
  const headers = new Headers();
  for (const name of ["authorization", "content-type"]) {
    if (request.headers[name]) headers.set(name, request.headers[name]);
  }
  const result = await handler[request.method](new Request(url, {
    method: request.method, headers,
    ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
  }));
  response.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
}

export async function checkSecretaryLifecycle({ revenueOwner, trafficDsn, secretaryMigrationDsn, secretaryAppDsn, tlsRoot }) {
  const directory = resolve(process.env.REVENUE_SECRETARY_WORKTREE);
  const executable = process.env.REVENUE_SECRETARY_PYTHON;
  assert.ok(executable && isAbsolute(executable), "Set REVENUE_SECRETARY_PYTHON to the virtual environment executable");
  const traffic = loopbackDsn(trafficDsn, "neuroseller", "traffic_app");
  const migrator = loopbackDsn(secretaryMigrationDsn, "secretary_v1_synthetic", "tg_secretary_migrator");
  const application = loopbackDsn(secretaryAppDsn, "secretary_v1_synthetic", "tg_secretary_app");
  assert.equal(migrator.port, traffic.port);
  assert.equal(application.port, traffic.port);

  const env = {
    MIGRATION_DATABASE_URL: pythonDsn(migrator, tlsRoot),
    V1_TEST_DATABASE_URL: pythonDsn(application, tlsRoot),
  };
  await python(executable, directory, ["-m", "alembic", "upgrade", "head"], env);
  await python(executable, directory, ["-m", "alembic", "check"], env);
  const connection = new pg.Client({
    connectionString: migrator.href,
    connectionTimeoutMillis: 4000,
    ssl: tlsRoot ? { rejectUnauthorized: true, ca: await readFile(tlsRoot, "utf8") } : false,
  });
  try {
    await connection.connect();
    await connection.query(await readFile(new URL("../postgres/tg-secretary-acl.sql", import.meta.url), "utf8"));
  } finally {
    await connection.end();
  }

  for (const role of ["secretary", "sales", "owner", "dot_receipt"]) {
    const token = credential();
    await revenueOwner.query(
      "insert into public.traffic_credentials(token_digest, actor, scope) values ($1, $2, $3)",
      [createHash("sha256").update(token).digest(), "fixture-stage-five-" + (role === "dot_receipt" ? "sales" : role), "engagement_" + role],
    );
    env["REVENUE_E2E_" + role.toUpperCase() + "_TOKEN"] = token;
  }
  const { rows: [offer] } = await revenueOwner.query(`
    insert into public.expert_offers(expert_profile_id,title,description,price_text,cta_text,is_active)
    select id,'Синтетический курс Revenue','Синтетическое описание','100 условных единиц','Уточнить детали',true
    from public.expert_profile where is_active order by id limit 1 returning id
  `);
  assert.ok(offer);
  env.REVENUE_E2E_OFFER_ID = offer.id;
  env.REVENUE_E2E_NODE = process.execPath;
  env.REVENUE_E2E_CLI = resolve("scripts/revenue-engagement.mjs");

  const originalUrl = process.env.TRAFFIC_POSTGRES_URL;
  process.env.TRAFFIC_POSTGRES_URL = traffic.href;
  let origin;
  const handler = await import("../app/api/traffic/v1/engagement/route.ts");
  const server = createServer((request, response) => {
    engage(request, response, origin, handler).catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
      else response.destroy();
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
    await python(executable, directory,
      ["-m", "pytest", "-p", "no:cacheprovider", "-p", "pytest_asyncio.plugin", "-q", "--tb=short", "tests/test_revenue_cross.py"],
      { ...env, REVENUE_E2E_ORIGIN: origin });
    console.log("PASS TG Secretary V1 Runtime ↔ Revenue OS HTTP ↔ existing sales CLI on isolated PostgreSQL");
  } finally {
    if (server.listening) {
      const closed = new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
      server.closeAllConnections();
      await closed;
    }
    if (originalUrl === undefined) delete process.env.TRAFFIC_POSTGRES_URL;
    else process.env.TRAFFIC_POSTGRES_URL = originalUrl;
  }
}
