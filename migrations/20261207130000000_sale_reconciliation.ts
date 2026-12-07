import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    INSERT INTO public.permissions (code, description) VALUES
      ('sales.payments.refund', 'Registrar devoluciones de cobros sin venta') ON CONFLICT (code) DO NOTHING;

    CREATE TABLE public.received_payments (
      id uuid PRIMARY KEY,
      journey_id uuid NOT NULL REFERENCES public.cash_journeys(id),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      received_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL,
      method text NOT NULL CHECK (method IN ('cash','transfer','other')),
      amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
      UNIQUE (id, journey_id)
    );
    CREATE INDEX received_payments_history_idx ON public.received_payments(recorded_at DESC, id DESC);
    CREATE INDEX received_payments_actor_history_idx ON public.received_payments(actor_id, recorded_at DESC, id DESC);
    CREATE INDEX received_payments_journey_method_idx ON public.received_payments(journey_id, method);

    ALTER TABLE public.sales ADD COLUMN received_payment_id uuid UNIQUE,
      ADD FOREIGN KEY (received_payment_id, journey_id) REFERENCES public.received_payments(id, journey_id);
    -- Enforce the new contract on inserts without rewriting historical sales.
    ALTER TABLE public.sales ADD CONSTRAINT sales_require_received_payment CHECK (received_payment_id IS NOT NULL) NOT VALID;

    CREATE TABLE public.received_payment_refunds (
      id uuid PRIMARY KEY,
      payment_id uuid NOT NULL REFERENCES public.received_payments(id),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      recorded_at timestamptz NOT NULL,
      amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
      reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500)
    );
    CREATE INDEX received_payment_refunds_history_idx ON public.received_payment_refunds(payment_id, recorded_at, id);
  `);
}

export function down(): never {
  throw new Error("La conciliación conserva evidencia; no se revierte automáticamente.");
}
