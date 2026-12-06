import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  // Allow per-user stock overrides even in a DB provisioned without the demo seed.
  pgm.sql(`INSERT INTO public.permissions (code, description) VALUES
    ('inventory.read', 'Consultar inventario disponible'),
    ('inventory.entry.create', 'Registrar entradas de productos terminados'),
    ('inventory.waste.create', 'Registrar daños, caducidades y pérdidas'),
    ('inventory.adjust', 'Realizar ajustes correctivos de inventario')
    ON CONFLICT (code) DO NOTHING`);
}

export function down(): never {
  throw new Error("Los permisos de inventario pueden estar referenciados; no se revierten automáticamente.");
}
