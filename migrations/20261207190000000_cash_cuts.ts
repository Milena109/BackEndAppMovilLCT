import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    -- Configuraci?n de horarios de caja por jornada. Predeterminados aprobados:
    -- cortes 07:00, 10:00, 13:00, 17:00 y 20:00; cierre definitivo 21:00.
    CREATE TABLE public.cash_schedule_settings (
      id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      cut_times text[] NOT NULL DEFAULT ARRAY['07:00','10:00','13:00','17:00','20:00'],
      final_close_time text NOT NULL DEFAULT '21:00',
      timezone text NOT NULL DEFAULT 'America/Guayaquil',
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid REFERENCES public.users(id),
      CHECK (cardinality(cut_times) BETWEEN 1 AND 12),
      CHECK (final_close_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
    );
    INSERT INTO public.cash_schedule_settings (id) VALUES (1);

    -- Cortes parciales y cierre definitivo. El conteo original se conserva;
    -- la conciliaci?n con operaciones pendientes queda provisional.
    CREATE TABLE public.cash_cuts (
      id uuid PRIMARY KEY,
      journey_id uuid NOT NULL REFERENCES public.cash_journeys(id),
      kind text NOT NULL CHECK (kind IN ('partial','final')),
      slot_time text CHECK (slot_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
      is_manual boolean NOT NULL DEFAULT false,
      counted_cash_cents bigint NOT NULL CHECK (counted_cash_cents BETWEEN 0 AND 9007199254740991),
      expected_cash_cents bigint NOT NULL,
      difference_cents bigint NOT NULL,
      justification text CHECK (char_length(btrim(justification)) BETWEEN 1 AND 500),
      withdrawn_cash_cents bigint NOT NULL CHECK (withdrawn_cash_cents BETWEEN 0 AND 9007199254740991),
      remaining_cash_cents bigint NOT NULL CHECK (remaining_cash_cents BETWEEN 0 AND 9007199254740991),
      status text NOT NULL DEFAULT 'provisional' CHECK (status IN ('provisional','consolidated')),
      actor_id uuid NOT NULL REFERENCES public.users(id),
      device_id uuid NOT NULL REFERENCES public.devices(id),
      session_id uuid NOT NULL REFERENCES public.auth_sessions(id),
      recorded_at timestamptz NOT NULL,
      CHECK (difference_cents = counted_cash_cents - expected_cash_cents),
      CHECK (difference_cents = 0 OR justification IS NOT NULL),
      CHECK (withdrawn_cash_cents = counted_cash_cents - remaining_cash_cents),
      CHECK (kind <> 'final' OR status = 'provisional')
    );
    CREATE INDEX cash_cuts_journey_idx ON public.cash_cuts (journey_id, recorded_at, id);
    CREATE UNIQUE INDEX cash_cuts_one_final ON public.cash_cuts (journey_id) WHERE kind = 'final';
  `);
}

export function down(): never {
  throw new Error("Los cortes de caja conservan evidencia financiera; no se revierten autom?ticamente.");
}
