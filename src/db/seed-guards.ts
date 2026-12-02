export function assertDemoSeedEnvironment(input: {
  nodeEnv: string | undefined;
  database: string;
}): void {
  if (input.nodeEnv !== "development") {
    throw new Error("El seed demo requiere NODE_ENV=development explícito.");
  }
  if (input.database !== "lct_dev") {
    throw new Error("El seed demo solo se permite en la base local lct_dev.");
  }
}

type SeedConnection = { query(sql: string): Promise<{ rows: unknown[] }> };

export async function withDemoSeedTransaction<T extends SeedConnection>(
  client: T,
  writeSeed: (connection: T) => Promise<void>
): Promise<void> {
  await client.query("BEGIN");
  try {
    // Mantener estable el conjunto de cuentas hasta confirmar los cambios de rol.
    await client.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
    const result = await client.query("SELECT 1 FROM users WHERE is_demo = false LIMIT 1");
    if (result.rows.length > 0) {
      throw new Error("El seed demo requiere una base sin cuentas no demo.");
    }
    await writeSeed(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
