import { ApiError } from "../../shared/http/errors.js";
import { recordOperation, requireOpenJourney } from "../../shared/commercial-receipts.js";
import type { InventoryDb } from "../inventory/inventory-db.js";
import { conflict, has, type Actor } from "../inventory/inventory.service.js";
import type { FinanceCategoriesQuery, FinanceHistoryQuery, FinanceMovementInput } from "./finance.schemas.js";

type CategoryRow = { id: string; kind: string; name: string };

const ACCESS: Record<FinanceMovementInput["kind"], "expenses.create" | "other_income.create" | "owner"> = {
  income: "other_income.create", expense: "expenses.create",
  owner_contribution: "owner", owner_withdrawal: "owner"
};

export class PostgresFinanceRepository {
  constructor(private readonly db: InventoryDb) {}

  async categories(input: FinanceCategoriesQuery) {
    const { rows } = await this.db.query<CategoryRow>(`SELECT id,kind,name FROM public.finance_categories
      WHERE is_active AND ($1::text IS NULL OR kind=$1) ORDER BY kind,name`, [input.kind ?? null]);
    return { items: rows };
  }

  async movement(input: FinanceMovementInput, actor: Actor) {
    const access = ACCESS[input.kind];
    if (access === "owner" && actor.user.role !== "admin") {
      throw ApiError.forbidden("FORBIDDEN", "Solo un administrador registra aportes y retiros del propietario");
    }
    if (access !== "owner" && !has(actor.user, access)) {
      throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para registrar este movimiento");
    }
    if ((input.kind === "income" || input.kind === "expense") && !input.categoryId) {
      throw conflict("CATEGORY_REQUIRED", "Seleccione una categoría");
    }
    return recordOperation(this.db, `finance.${input.kind}`, input.operationId,
      [input.journeyId, input.kind, input.categoryId ?? null, input.concept, input.amountCents, input.method], actor,
      async (db, device, at) => {
        await requireOpenJourney(db, input.journeyId);
        const owner = input.kind === "owner_contribution" || input.kind === "owner_withdrawal";
        let category: CategoryRow | null = null;
        if (!owner) {
          const expectedKind = input.kind === "income" ? "income" : "expense";
          const result = await db.query<CategoryRow>(`SELECT id,kind,name FROM public.finance_categories
            WHERE id=$1 AND is_active`, [input.categoryId]);
          category = result.rows[0] ?? null;
          if (!category) throw conflict("CATEGORY_NOT_FOUND", "La categoría no existe o está desactivada");
          if (category.kind !== expectedKind) {
            throw conflict("CATEGORY_KIND_MISMATCH", "La categoría no corresponde al tipo de movimiento");
          }
        }
        const categoryName = category?.name ?? (input.kind === "owner_contribution" ?
          "Aporte del propietario" : "Retiro del propietario");
        await db.query(`INSERT INTO public.finance_movements (id,journey_id,kind,category_id,category_name,concept,
          amount_cents,method,actor_id,device_id,session_id,occurred_at,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
        [input.operationId, input.journeyId, input.kind, category?.id ?? null, categoryName, input.concept,
          input.amountCents, input.method, actor.user.id, device, actor.sessionId, at]);
        return { journeyId: input.journeyId, movementId: input.operationId, movementKind: input.kind,
          categoryId: category?.id ?? null, categoryName, concept: input.concept,
          amountCents: input.amountCents, method: input.method };
      });
  }

  async history(input: FinanceHistoryQuery, actor: Actor) {
    const { rows } = await this.db.query(`SELECT m.id AS "movementId",m.journey_id AS "journeyId",m.kind,
      m.category_id AS "categoryId",m.category_name AS "categoryName",m.concept,m.amount_cents::text AS "amountCents",
      m.method,m.occurred_at AS "occurredAt",m.recorded_at AS "recordedAt",u.username AS "actorName"
      FROM public.finance_movements m JOIN public.users u ON u.id=m.actor_id
      WHERE ($1::uuid IS NULL OR m.journey_id=$1)
        AND ($2::boolean OR m.kind NOT IN ('owner_contribution','owner_withdrawal'))
      ORDER BY m.recorded_at DESC,m.id DESC LIMIT $3`,
    [input.journeyId ?? null, actor.user.role === "admin", input.limit]);
    return { items: rows.map(row => ({ ...row, amountCents: Number(row.amountCents),
      occurredAt: row.occurredAt.toISOString(), recordedAt: row.recordedAt.toISOString() })) };
  }
}

export type FinanceRepository = Pick<PostgresFinanceRepository, "categories" | "movement" | "history">;
