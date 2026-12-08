import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    -- Caja: movimientos de efectivo de la jornada (depósitos y retiros con motivo).
    CREATE TABLE public.cash_movements (
      id uuid PRIMARY KEY,
      journey_id uuid NOT NULL REFERENCES public.cash_journeys(id),
      kind text NOT NULL CHECK (kind IN ('deposit','withdrawal')),
      amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
      reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      recorded_at timestamptz NOT NULL
    );
    CREATE INDEX cash_movements_journey_idx ON public.cash_movements (journey_id, recorded_at, id);

    -- Cierre provisional: conserva el conteo físico original aunque lleguen
    -- operaciones tardías; la consolidación exige conciliación administrativa.
    CREATE TABLE public.cash_closures (
      id uuid PRIMARY KEY,
      journey_id uuid NOT NULL UNIQUE REFERENCES public.cash_journeys(id),
      counted_cash_cents bigint NOT NULL CHECK (counted_cash_cents BETWEEN 0 AND 9007199254740991),
      expected_cash_cents bigint NOT NULL,
      expected_transfer_cents bigint NOT NULL,
      expected_other_cents bigint NOT NULL,
      difference_cents bigint NOT NULL,
      justification text CHECK (char_length(btrim(justification)) BETWEEN 1 AND 500),
      status text NOT NULL DEFAULT 'provisional' CHECK (status IN ('provisional','consolidated')),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      recorded_at timestamptz NOT NULL,
      CHECK (difference_cents = counted_cash_cents - expected_cash_cents),
      CHECK (difference_cents = 0 OR justification IS NOT NULL),
      CHECK (status = 'provisional')
    );

    -- Categorías de gasto iniciales aprobadas (AGENTS §6.3). Los ingresos
    -- usan una categoría propia del negocio o la genérica "Otros ingresos".
    CREATE TABLE public.finance_categories (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind text NOT NULL CHECK (kind IN ('income','expense')),
      name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (kind, name)
    );
    INSERT INTO public.finance_categories (kind, name) VALUES
      ('expense','Compra de productos'), ('expense','Servicios básicos'),
      ('expense','Sueldos y salarios'), ('expense','Limpieza'), ('expense','Otros gastos'),
      ('income','Otros ingresos');

    CREATE TABLE public.finance_movements (
      id uuid PRIMARY KEY,
      journey_id uuid NOT NULL REFERENCES public.cash_journeys(id),
      kind text NOT NULL CHECK (kind IN ('income','expense','owner_contribution','owner_withdrawal')),
      category_id uuid REFERENCES public.finance_categories(id),
      category_name text NOT NULL CHECK (char_length(btrim(category_name)) BETWEEN 1 AND 80),
      concept text NOT NULL CHECK (char_length(btrim(concept)) BETWEEN 1 AND 500),
      amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
      method text NOT NULL CHECK (method IN ('cash','transfer','other')),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      occurred_at timestamptz NOT NULL,
      recorded_at timestamptz NOT NULL,
      CHECK ((kind IN ('income','expense') AND category_id IS NOT NULL)
        OR (kind IN ('owner_contribution','owner_withdrawal') AND category_id IS NULL))
    );
    CREATE INDEX finance_movements_journey_idx ON public.finance_movements (journey_id, recorded_at, id);

    -- Anulaciones: solicitud del trabajador y decisión exclusiva del administrador.
    CREATE TABLE public.sale_annulment_requests (
      id uuid PRIMARY KEY,
      sale_id uuid NOT NULL REFERENCES public.sales(id),
      requested_by uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      reason text NOT NULL CHECK (reason IN ('wrong_record','customer_cancelled','wrong_product',
        'wrong_quantity','wrong_payment_method','duplicate_sale','other')),
      notes text CHECK (char_length(btrim(notes)) BETWEEN 1 AND 500),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      requested_at timestamptz NOT NULL,
      decided_by uuid REFERENCES public.users(id),
      decided_at timestamptz,
      decision_notes text CHECK (char_length(btrim(decision_notes)) BETWEEN 1 AND 500),
      CHECK ((status = 'pending') = (decided_by IS NULL AND decided_at IS NULL)),
      CHECK (reason <> 'other' OR notes IS NOT NULL)
    );
    CREATE UNIQUE INDEX sale_annulment_one_pending ON public.sale_annulment_requests(sale_id)
      WHERE status = 'pending';

    -- Devoluciones: dinero efectivamente devuelto por el método original.
    CREATE TABLE public.sale_returns (
      id uuid PRIMARY KEY,
      sale_id uuid NOT NULL REFERENCES public.sales(id),
      request_id uuid UNIQUE REFERENCES public.sale_annulment_requests(id),
      refund_id uuid NOT NULL UNIQUE REFERENCES public.received_payment_refunds(id),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      recorded_at timestamptz NOT NULL,
      amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
      reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
      kind text NOT NULL CHECK (kind IN ('annulment','partial'))
    );
    CREATE UNIQUE INDEX sale_returns_one_annulment ON public.sale_returns(sale_id) WHERE kind = 'annulment';

    CREATE TABLE public.sale_return_items (
      return_id uuid NOT NULL REFERENCES public.sale_returns(id),
      product_id uuid NOT NULL,
      quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10000),
      sellable boolean NOT NULL,
      subtotal_cents bigint NOT NULL CHECK (subtotal_cents BETWEEN 1 AND 9007199254740991),
      PRIMARY KEY (return_id, product_id),
      FOREIGN KEY (product_id) REFERENCES public.catalog_products(id)
    );
  `);
}

export function down(): never {
  throw new Error("La etapa 5 conserva evidencia financiera; no se revierte automáticamente.");
}
