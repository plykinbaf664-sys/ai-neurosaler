// Runs the Traffic Hub suite on a fresh, authenticated, loopback-only PostgreSQL cluster.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const { default: pg } = await import(process.env.TRAFFIC_PG_MODULE ? pathToFileURL(process.env.TRAFFIC_PG_MODULE).href : "pg");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG[A-Z_]+$/i.test(key)));
const username = "traffic_audit_admin";
const password = randomBytes(32).toString("hex");
const temp = resolve(tmpdir());
const work = await mkdtemp(join(temp, "traffic-hub-postgres-"));
const cluster = join(work, "data");
const log = join(work, "postgres.log");
const passwordFile = join(work, "password");
let starting = false;
let keepLogs = false;
let exitCode = 0;

function pgCommand(command, args, stdio = "pipe", timeout = 30000) {
  const file = process.platform === "win32" ? command + ".exe" : command;
  const binary = process.env.TRAFFIC_PG_BIN ? resolve(process.env.TRAFFIC_PG_BIN, file) : file;
  const result = spawnSync(binary, args, { env, windowsHide: true, encoding: "utf8", stdio, timeout });
  if (result.error) throw result.error;
  return result;
}

function requireSuccess(name, result) {
  if (result.status !== 0) {
    throw new Error(name + " exited with " + result.status + "\n" + (result.stdout ?? "") + (result.stderr ?? ""));
  }
}

async function reservePort() {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return port;
}

try {
  const port = await reservePort();
  await writeFile(passwordFile, password + "\n", { flag: "wx", mode: 0o600 });
  const initializationLog = await open(join(work, "initdb.log"), "w");
  try {
    requireSuccess("initdb", pgCommand("initdb", [
      "-D", cluster, "-U", username, "--pwfile=" + passwordFile,
      "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C",
    ], ["ignore", initializationLog.fd, initializationLog.fd], 90000));
  } finally {
    await initializationLog.close();
    await rm(passwordFile, { force: true });
  }

  starting = true;
  requireSuccess("pg_ctl start", pgCommand("pg_ctl", [
    "-D", cluster, "-l", log, "-o", "-h 127.0.0.1 -p " + port + " -c max_connections=20",
    "-w", "-t", "20", "start",
  ], "ignore"));

  const admin = new pg.Client({
    host: "127.0.0.1", port, user: username, password, database: "postgres",
    connectionTimeoutMillis: 3000, statement_timeout: 8000,
  });
  try {
    await admin.connect();
    await admin.query("create database traffic_audit");
  } finally {
    await admin.end();
  }
  const checks = spawnSync(process.execPath, [
    "--test", fileURLToPath(new URL("../tests/traffic-hub-postgres.mjs", import.meta.url)),
  ], {
    env: { ...env, TRAFFIC_AUDIT_PORT: String(port), TRAFFIC_AUDIT_PASSWORD: password },
    stdio: "inherit", windowsHide: true, timeout: 120000,
  });
  if (checks.error) throw checks.error;
  exitCode = checks.status ?? 1;
  keepLogs = exitCode !== 0;
} catch (error) {
  console.error(error);
  exitCode = 1;
  keepLogs = true;
} finally {
  if (starting) {
    try {
      const pid = await readFile(join(cluster, "postmaster.pid"), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (pid) requireSuccess("pg_ctl stop", pgCommand("pg_ctl", ["-D", cluster, "-m", "fast", "-w", "-t", "20", "stop"]));
    } catch (error) {
      console.error(error);
      exitCode = 1;
      keepLogs = true;
    }
  }
  if (keepLogs) {
    console.error("Disposable cluster retained for diagnosis at " + work + ". PostgreSQL log if initialized: " + log);
  } else {
    assertOwnTempDirectory(work, temp);
    await rm(work, { recursive: true, force: true });
  }
}
process.exitCode = exitCode;

function assertOwnTempDirectory(path, parent) {
  if (dirname(resolve(path)) !== parent || !path.startsWith(join(parent, "traffic-hub-postgres-"))) {
    throw new Error("Unexpected disposable cluster directory: " + path);
  }
}
