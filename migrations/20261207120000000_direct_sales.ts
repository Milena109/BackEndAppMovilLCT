import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    INSERT INTO public.permissions (code, description) VALUES
      ('sales.create', 'Registrar ventas'), ('sales.read.own', 'Consultar sus propias ventas'),
      ('sales.read.all', 'Consultar ventas de otros trabajadores'), ('cash.open', 'Abrir la jornada de caja'),
      ('cash.read.jornada', 'Consultar la jornada compartida') ON CONFLICT (code) DO NOTHING;

    CREATE TABLE public.cash_journeys (
      id uuid PRIMARY KEY,
      business_date date NOT NULL,
      initial_cash_cents bigint NOT NULL CHECK (initial_cash_cents BETWEEN 0 AND 9007199254740991),
      opened_by uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      opened_at timestamptz NOT NULL,
      closed_at timestamptz CHECK (closed_at >= opened_at),
      CHECK (business_date = (opened_at AT TIME ZONE 'America/Guayaquil')::date)
    );
    CREATE UNIQUE INDEX cash_one_open_journey ON public.cash_journeys ((true)) WHERE closed_at IS NULL;

    ALTER TABLE public.inventory_movements DROP CONSTRAINT inventory_kind,
      ADD CONSTRAINT inventory_kind CHECK (kind IN ('opening','purchase','production','damage','expiry',
        'loss','shortage','surplus','costCompletion','sale'));

    CREATE TABLE public.sales (
      id uuid PRIMARY KEY,
      journey_id uuid NOT NULL REFERENCES public.cash_journeys(id),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      recorded_at timestamptz NOT NULL,
      total_cents bigint NOT NULL CHECK (total_cents BETWEEN 1 AND 9007199254740991),
      UNIQUE (id, total_cents)
    );
    CREATE INDEX sales_history_idx ON public.sales (recorded_at DESC, id DESC);
    CREATE INDEX sales_actor_history_idx ON public.sales (actor_id, recorded_at DESC, id DESC);

    CREATE TABLE public.sale_items (
      sale_id uuid NOT NULL REFERENCES public.sales(id),
      product_id uuid NOT NULL,
      product_code text NOT NULL,
      product_name text NOT NULL,
      price_version integer NOT NULL,
      unit_price_cents integer NOT NULL CHECK (unit_price_cents > 0),
      quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10000),
      subtotal_cents bigint NOT NULL CHECK (subtotal_cents BETWEEN 1 AND 9007199254740991),
      breakdown jsonb NOT NULL CHECK (jsonb_typeof(breakdown)='array'),
      movement_id uuid NOT NULL UNIQUE,
      historical_cost jsonb CHECK (jsonb_typeof(historical_cost)='object'),
      PRIMARY KEY (sale_id, product_id),
      FOREIGN KEY (product_id, price_version) REFERENCES public.catalog_price_versions(product_id, version),
      FOREIGN KEY (product_id, movement_id) REFERENCES public.inventory_movements(product_id, operation_id)
    );

    -- A received payment is also the journey's collection event; no duplicate cash/income row.
    CREATE TABLE public.sale_payments (
      id uuid PRIMARY KEY,
      sale_id uuid NOT NULL UNIQUE,
      journey_id uuid NOT NULL REFERENCES public.cash_journeys(id),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      recorded_at timestamptz NOT NULL,
      method text NOT NULL CHECK (method IN ('cash','transfer','other')),
      amount_cents bigint NOT NULL,
      FOREIGN KEY (sale_id, amount_cents) REFERENCES public.sales(id, total_cents)
    );
    CREATE INDEX sale_payments_journey_method_idx ON public.sale_payments(journey_id, method);

    CREATE TABLE public.commercial_receipts (
      operation_id uuid PRIMARY KEY,
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
      ack jsonb NOT NULL CHECK (jsonb_typeof(ack)='object')
    );
  `);
}

export function down(): never {
  throw new Error("La migración comercial conserva evidencia; no se revierte automáticamente.");
}
