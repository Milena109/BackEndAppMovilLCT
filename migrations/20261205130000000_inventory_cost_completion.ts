import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    CREATE TABLE public.inventory_cost_grants (
      id uuid PRIMARY KEY,
      worker_id uuid NOT NULL REFERENCES public.users(id),
      mode text NOT NULL CHECK (mode IN ('permanent','temporary','singleUse')),
      granted_by uuid NOT NULL REFERENCES public.users(id),
      granted_device_id uuid NOT NULL REFERENCES public.devices(id),
      granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz,
      reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
      UNIQUE (id, worker_id, mode),
      CHECK (CASE mode WHEN 'temporary' THEN expires_at IS NOT NULL AND expires_at > granted_at
                       ELSE expires_at IS NULL END)
    );
    CREATE INDEX inventory_cost_grants_worker_idx ON public.inventory_cost_grants(worker_id, granted_at DESC, id DESC);
    CREATE TABLE public.inventory_cost_grant_revocations (
      grant_id uuid PRIMARY KEY REFERENCES public.inventory_cost_grants(id),
      revoked_by uuid NOT NULL REFERENCES public.users(id),
      revoked_device_id uuid NOT NULL REFERENCES public.devices(id),
      revoked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500)
    );

    -- Locate the four old CHECKs by their referenced columns (not auto-generated names).
    DO $block$
    DECLARE c record; replaced integer := 0;
    BEGIN
      FOR c IN SELECT conname FROM pg_constraint
        WHERE conrelid='public.inventory_movements'::regclass AND contype='c'
          AND (pg_get_constraintdef(oid) LIKE 'CHECK ((kind = ANY%'
            OR pg_get_constraintdef(oid) LIKE 'CHECK ((quantity > 0))'
            OR pg_get_constraintdef(oid) LIKE '%num_nonnulls%'
            OR pg_get_constraintdef(oid) LIKE '%stock_after% - stock_before%')
      LOOP
        EXECUTE format('ALTER TABLE public.inventory_movements DROP CONSTRAINT %I', c.conname);
        replaced := replaced + 1;
      END LOOP;
      IF replaced <> 4 THEN RAISE EXCEPTION 'Unexpected inventory constraints: %', replaced; END IF;
    END $block$;

    ALTER TABLE public.inventory_movements
      ADD COLUMN ledger_format smallint NOT NULL DEFAULT 1,
      ADD COLUMN cost_grant_id uuid,
      ADD COLUMN cost_grant_mode text,
      ADD CONSTRAINT inventory_grant_actor_fk FOREIGN KEY (cost_grant_id, actor_id, cost_grant_mode)
        REFERENCES public.inventory_cost_grants(id, worker_id, mode),
      ADD CONSTRAINT inventory_ledger_format CHECK (ledger_format IN (1,2)),
      ADD CONSTRAINT inventory_kind CHECK (kind IN ('opening','purchase','production','damage','expiry','loss','shortage','surplus','costCompletion')),
      ADD CONSTRAINT inventory_quantity_v2 CHECK (CASE WHEN kind='costCompletion' THEN quantity=0 ELSE quantity>0 END),
      ADD CONSTRAINT inventory_delta_v2 CHECK (stock_after::bigint - stock_before = CASE
        WHEN kind IN ('opening','purchase','production','surplus') THEN quantity
        WHEN kind='costCompletion' THEN 0 ELSE -quantity END),
      ADD CONSTRAINT inventory_cost_v2 CHECK (CASE
        WHEN kind IN ('opening','costCompletion') OR (kind='surplus' AND ledger_format=2)
          THEN num_nonnulls(cost_unit_10000,cost_total_cents)=1
        WHEN kind IN ('purchase','production') THEN num_nonnulls(cost_unit_10000,cost_total_cents)<=1
        ELSE num_nonnulls(cost_unit_10000,cost_total_cents)=0 END),
      ADD CONSTRAINT inventory_completion_reference CHECK (kind<>'costCompletion' OR reference_operation_id IS NOT NULL),
      ADD CONSTRAINT inventory_grant_fields CHECK ((cost_grant_id IS NULL AND cost_grant_mode IS NULL) OR
        (cost_grant_id IS NOT NULL AND cost_grant_mode IS NOT NULL AND num_nonnulls(cost_unit_10000,cost_total_cents)=1)),
      ADD CONSTRAINT inventory_no_stale_snapshots CHECK (ledger_format=1 OR (value_before_10000 IS NULL AND value_after_10000 IS NULL));

    ALTER TABLE public.inventory_movements ALTER COLUMN ledger_format SET DEFAULT 2;
    CREATE UNIQUE INDEX inventory_one_completion ON public.inventory_movements(reference_operation_id) WHERE kind='costCompletion';
    CREATE UNIQUE INDEX inventory_one_grant_use ON public.inventory_movements(cost_grant_id) WHERE cost_grant_mode='singleUse';
  `);
}

export function down(): never {
  throw new Error("La migración de costos conserva el historial; no se revierte automáticamente.");
}
