import { randomUUID } from "node:crypto";
import pg from "pg";
import { argon2PasswordHasher } from "../src/modules/auth/password.js";
import { connectionOptions, verifyConnection } from "./config.js";

export function appPool() {
  return new pg.Pool({ ...connectionOptions("app", process.env), max: 4,
    // pg-pool espera esta promesa también para los clientes de pool.query().
    onConnect: client => verifyConnection(client, "app") });
}

export class Fixtures {
  private readonly owned = new Map<string, string>();
  constructor(private readonly pool: pg.Pool) {}

  worker(active = true) { return this.user("worker", active); }

  async user(role: "admin" | "worker", active = true) {
    const id = randomUUID();
    const username = `it.${id}`;
    const password = randomUUID();
    await this.pool.query(`INSERT INTO users (id, username, password_hash, role_code, is_active, is_demo)
      VALUES ($1,$2,$3,$4,$5,false)`, [id, username, await argon2PasswordHasher.hash(password), role, active]);
    this.owned.set(id, username);
    return { id, username, password };
  }

  async clean() {
    if (!this.owned.size) return;
    const client = await this.pool.connect();
    try {
      await verifyConnection(client, "app");
      await client.query("BEGIN");
      for (const [id, username] of this.owned) {
        const fixture = await client.query("SELECT id FROM users WHERE id=$1 AND username=$2 FOR UPDATE", [id, username]);
        if (fixture.rowCount !== 1) throw new Error("Cleanup cancelado: fixture no reconocible.");
        // La FK de auditoría es SET NULL, no CASCADE: borrar primero solo sus eventos.
        await client.query("DELETE FROM auth_audit_log WHERE user_id=$1", [id]);
        await client.query("DELETE FROM users WHERE id=$1 AND username=$2", [id, username]);
      }
      await client.query("COMMIT");
      this.owned.clear();
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
