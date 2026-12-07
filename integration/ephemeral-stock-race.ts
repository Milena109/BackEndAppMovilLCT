import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runner } from "node-pg-migrate";
import { appGrantStatements, role, requireTest, verifyProfilePrivileges } from "./config.js";
import { lastStockRace } from "./last-stock-race.case.js";

requireTest(process.env);
assert(!Object.keys(process.env).some(key => /^(PG|DATABASE_URL$)/i.test(key)), "Entorno de conexión no aislado.");
assert.equal(process.platform, "win32", "Este lanzador requiere PostgreSQL 18 local para Windows.");
assert.equal(process.argv.length, 2, "No se aceptan destinos ni rutas de clúster externos.");
const bin = "C:\\Program Files\\PostgreSQL\\18\\bin";
const temp = await realpath("C:\\Users\\Admin\\AppData\\Local\\Temp\\opencode");
const env = Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE"]
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));
const command = (exe: string, args: string[], detachedServer = false) => execFileSync(join(bin, `${exe}.exe`), args,
  { env, shell: false, encoding: "utf8", timeout: 60_000, stdio: detachedServer ? "ignore" : ["ignore", "pipe", "pipe"] });

async function freePort() {
  const socket = createServer();
  await new Promise<void>((done, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", done);
  });
  const address = socket.address();
  await new Promise<void>((done, reject) => socket.close(err => err ? reject(err) : done()));
  assert(address && typeof address === "object" && address.port !== 5432);
  return address.port;
}

const port = await freePort();
const nonce = randomBytes(12).toString("hex");
const database = `lct_ephemeral_${nonce}`;
const owner = `qa_${nonce}`;
const password = () => randomBytes(32).toString("hex");
const ownerPassword = password(), appPassword = password(), migratorPassword = password();
const dir = await mkdtemp(join(temp, "lct-stock-race-"));
const data = join(dir, "data"), pwfile = join(dir, "init.pw");
const options = (user: string, secret: string, db = database): pg.ClientConfig => ({
  host: "127.0.0.1", port, database: db, user, password: secret, ssl: false,
  connectionTimeoutMillis: 5000, options: "-c search_path=public -c statement_timeout=20000 -c idle_in_transaction_session_timeout=30000"
});

async function verify(client: Pick<pg.ClientBase, "query">, user: string, db: string) {
  const { rows } = await client.query(`SELECT current_database() AS db, current_user AS usr, session_user AS login,
    host(inet_server_addr()) AS address, inet_server_port() AS port, current_setting('cluster_name') AS cluster`);
  assert.deepEqual(rows, [{ db, usr: user, login: user, address: "127.0.0.1", port, cluster: database }]);
}

async function useClient(config: pg.ClientConfig, work: (client: pg.Client) => Promise<void>) {
  const client = new pg.Client(config);
  try {
    await client.connect();
    await verify(client, config.user!, config.database!);
    await work(client);
  } finally { await client.end(); }
}

let starting = false;
try {
  await writeFile(pwfile, `${ownerPassword}\n`, { flag: "wx" });
  try {
    command("initdb", ["-D", data, "-U", owner, "--auth=scram-sha-256", "--pwfile", pwfile,
      "--encoding=UTF8", "--no-locale", "--no-sync"]);
  } finally { await rm(pwfile, { force: true }); }
  starting = true;
  // A Windows postgres child can keep inherited pipes open after pg_ctl exits.
  command("pg_ctl", ["start", "-D", data, "-l", join(dir, "postgres.log"), "-w", "-t", "20", "-o",
    `-h 127.0.0.1 -p ${port} -c cluster_name=${database}`], true);

  await useClient(options(owner, ownerPassword, "postgres"), async client => {
    const { rows } = await client.query<{ data_directory: string }>("SHOW data_directory");
    assert.equal(resolve(rows[0]!.data_directory), resolve(data));
    await client.query(`CREATE DATABASE ${database}`);
    // All identifiers and passwords below are local constants or generated hex, never operator input.
    await client.query(`CREATE ROLE ${role.migrator} LOGIN PASSWORD '${migratorPassword}';
      CREATE ROLE ${role.app} LOGIN PASSWORD '${appPassword}';
      REVOKE ALL ON DATABASE ${database} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${database} TO ${role.app}, ${role.migrator}`);
  });
  await useClient(options(owner, ownerPassword), async client => {
    await client.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO ${role.app};
      GRANT USAGE, CREATE ON SCHEMA public TO ${role.migrator}`);
  });
  await useClient(options(role.migrator, migratorPassword), async client => {
    await verifyProfilePrivileges(client, "migrator");
    await runner({ dbClient: client, direction: "up", schema: "public",
      dir: fileURLToPath(new URL("../migrations/", import.meta.url)), migrationsTable: "pgmigrations",
      checkOrder: true, singleTransaction: true, log: () => {} });
    await client.query(`INSERT INTO public.roles (code,name) VALUES ('admin','Administrador'),('worker','Trabajador');
      INSERT INTO public.permissions (code,description) VALUES ('reports.general','Consultar reportes generales') ON CONFLICT DO NOTHING;
      ${appGrantStatements().join(";\n")}`);
  });

  const pool = () => new pg.Pool({ ...options(role.app, appPassword), max: 1, onConnect: async client => {
    await verify(client, role.app, database);
    await verifyProfilePrivileges(client, "app");
  } });
  const observer = pool(), first = pool(), second = pool();
  try { await lastStockRace(observer, first, second); }
  finally { await Promise.all([observer.end(), first.end(), second.end()]); }
} finally {
  // Stop only the process owned by the freshly created data directory; never address a Windows service.
  if (starting) {
    const status = (() => {
      try { command("pg_ctl", ["status", "-D", data]); return 0; }
      catch (error) { return (error as { status?: number }).status; }
    })();
    if (status === 0) command("pg_ctl", ["stop", "-D", data, "-m", "fast", "-w", "-t", "20"]);
    else if (status !== 3) throw new Error(`No se confirmó la detención del clúster propio; revisar ${dir}`);
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.info(`OK: carrera de última unidad (1 caso, PostgreSQL efímero puerto ${port}); clúster eliminado.`);
