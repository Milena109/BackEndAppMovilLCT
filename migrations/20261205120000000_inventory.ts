import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    INSERT INTO public.permissions (code, description) VALUES
      ('inventory.cost.write', 'Registrar costos de nuevas entradas de inventario'),
      ('inventory.cost.read', 'Consultar costos y valoración de inventario')
    ON CONFLICT (code) DO NOTHING;

    -- One immutable row is the movement, balance snapshot and committed ACK source.
    CREATE TABLE public.inventory_movements (
      operation_id uuid PRIMARY KEY,
      payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
      product_id uuid NOT NULL REFERENCES public.catalog_products(id),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL,
      version integer NOT NULL CHECK (version > 0),
      kind text NOT NULL CHECK (kind IN ('opening', 'purchase', 'production', 'damage', 'expiry', 'loss', 'shortage', 'surplus')),
      reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
      occurred_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      reference_operation_id uuid,
      stock_before integer NOT NULL CHECK (stock_before >= 0),
      stock_after integer NOT NULL CHECK (stock_after >= 0),
      quantity integer NOT NULL CHECK (quantity > 0),
      cost_unit_10000 numeric(15,0) CHECK (cost_unit_10000 > 0),
      cost_total_cents numeric(15,0) CHECK (cost_total_cents > 0),
      entry_value_10000 numeric(30,0) GENERATED ALWAYS AS
        (coalesce(cost_unit_10000 * quantity, cost_total_cents * 100)) STORED,
      value_before_10000 numeric(30,0) CHECK (value_before_10000 >= 0),
      value_after_10000 numeric(30,0) CHECK (value_after_10000 >= 0),
      UNIQUE (product_id, version),
      UNIQUE (product_id, operation_id),
      FOREIGN KEY (product_id, reference_operation_id) REFERENCES public.inventory_movements(product_id, operation_id),
      CHECK (reference_operation_id IS DISTINCT FROM operation_id),
      CHECK (kind <> 'opening' OR (version = 1 AND stock_before = 0)),
      CHECK (stock_after::bigint - stock_before = CASE WHEN kind IN ('opening','purchase','production','surplus')
        THEN quantity ELSE -quantity END),
      CHECK ((kind IN ('opening','purchase','production') AND num_nonnulls(cost_unit_10000,cost_total_cents)=1 AND
                value_after_10000 IS NOT DISTINCT FROM value_before_10000 + coalesce(cost_unit_10000 * quantity, cost_total_cents * 100))
             OR (kind NOT IN ('opening','purchase','production') AND num_nonnulls(cost_unit_10000,cost_total_cents,value_after_10000)=0))
    );
    CREATE INDEX inventory_movements_actor_idx ON public.inventory_movements (product_id, actor_id, version DESC);
  `);
}

export function down(): never {
  throw new Error("La migración de inventario conserva el historial; no se revierte automáticamente.");
}
