import type { MigrationBuilder } from "node-pg-migrate";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    CREATE TABLE public.catalog_categories (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL CONSTRAINT catalog_category_name_unique UNIQUE
        CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120),
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      created_by uuid REFERENCES public.users (id),
      updated_by uuid REFERENCES public.users (id)
    );

    INSERT INTO public.catalog_categories (name) VALUES
      ('Panadería'), ('Pastelería'), ('Dulces y repostería'), ('Postres'),
      ('Polaca'), ('Bebidas'), ('Productos de temporada');

    CREATE TABLE public.catalog_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      category_id uuid NOT NULL REFERENCES public.catalog_categories (id),
      code text COLLATE "C" NOT NULL CONSTRAINT catalog_product_code_unique UNIQUE
        CHECK (code = btrim(code) AND char_length(code) BETWEEN 1 AND 64),
      name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 120),
      stock_alert_threshold integer NOT NULL CHECK (stock_alert_threshold >= 0),
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      created_by uuid NOT NULL REFERENCES public.users (id),
      updated_by uuid NOT NULL REFERENCES public.users (id)
    );
    CREATE INDEX catalog_products_category_idx ON public.catalog_products (category_id, id);

    -- Keep the promotion set in the same append-only row as its unit price.
    CREATE FUNCTION public.catalog_valid_promotions(items jsonb) RETURNS boolean
      LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
      DECLARE item jsonb; qty numeric; cents numeric; seen integer[] := '{}';
      BEGIN
        IF jsonb_typeof(items) <> 'array' THEN RETURN false; END IF;
        IF jsonb_array_length(items) > 32 THEN RETURN false; END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
          IF jsonb_typeof(item) <> 'object' THEN RETURN false; END IF;
          IF NOT (item ? 'quantity' AND item ? 'priceCents') OR item - 'quantity' - 'priceCents' <> '{}'::jsonb
             OR jsonb_typeof(item->'quantity') <> 'number' OR jsonb_typeof(item->'priceCents') <> 'number'
          THEN RETURN false; END IF;
          qty := (item->>'quantity')::numeric;
          cents := (item->>'priceCents')::numeric;
          IF qty <> trunc(qty) OR qty NOT BETWEEN 2 AND 10000
             OR cents <> trunc(cents) OR cents NOT BETWEEN 1 AND 2147483647
          THEN RETURN false; END IF;
          IF qty::integer = ANY(seen) THEN RETURN false; END IF;
          seen := array_append(seen, qty::integer);
        END LOOP;
        RETURN true;
      END;
    $$;

    CREATE TABLE public.catalog_price_versions (
      product_id uuid NOT NULL REFERENCES public.catalog_products (id),
      version integer NOT NULL CHECK (version > 0),
      unit_price_cents integer NOT NULL CHECK (unit_price_cents > 0),
      promotions jsonb NOT NULL CHECK (public.catalog_valid_promotions(promotions)),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      created_by uuid NOT NULL REFERENCES public.users (id),
      PRIMARY KEY (product_id, version)
    );
  `);
}

export function down(): never {
  throw new Error("La migración de catálogo conserva datos e historial; no se revierte automáticamente.");
}
