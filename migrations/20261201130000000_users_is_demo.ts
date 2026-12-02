import type { MigrationBuilder } from "node-pg-migrate";

/**
 * Marca las cuentas creadas por el seed de demostración para que el seed
 * nunca sobrescriba cuentas reales con el mismo nombre.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn("users", {
    is_demo: { type: "boolean", notNull: true, default: false }
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumn("users", "is_demo");
}
