import { ApiError } from "../../shared/http/errors.js";
import { recordOperation, requireOpenJourney } from "../../shared/commercial-receipts.js";
import type { InventoryDb, Sql } from "../inventory/inventory-db.js";
import { conflict, type Actor } from "../inventory/inventory.service.js";
import type { CashCloseInput, CashCutInput, CashHistoryQuery, CashMovementInput } from "./cash.schemas.js";

type JourneyRow = { id: string; business_date: string; opened_at: Date; closed_at: Date | null;
  initial_cash_cents: string };
type TotalsRow = Record<string, string>;
type CutRow = { id: string; kind: "partial" | "final"; slot_time: string | null; is_manual: boolean;
  counted_cash_cents: string; expected_cash_cents: string; difference_cents: string; justification: string | null;
  withdrawn_cash_cents: string; remaining_cash_cents: string; status: "provisional" | "consolidated";
  recorded_at: Date; actor_name: string };

const journeyNotFound = () => ApiError.notFound("CASH_JOURNEY_NOT_FOUND", "Jornada de caja no encontrada");
const n = (value: string | undefined) => Number(value ?? 0);

export const DEFAULT_CUT_TIMES = ["07:00", "10:00", "13:00", "17:00", "20:00"] as const;
export const DEFAULT_FINAL_CLOSE_TIME = "21:00";
export const DEFAULT_TIMEZONE = "America/Guayaquil";

export type JourneyTotals = { initialCashCents: number; cash: number; transfer: number; other: number };
export type CashSchedule = { cutTimes: string[]; finalCloseTime: string; timezone: string };

async function schedule(db: Sql): Promise<CashSchedule> {
  const { rows: [row] } = await db.query<{ cut_times: string[]; final_close_time: string; timezone: string }>(
    "SELECT cut_times,final_close_time,timezone FROM public.cash_schedule_settings WHERE id=1");
  return row
    ? { cutTimes: row.cut_times, finalCloseTime: row.final_close_time, timezone: row.timezone }
    : { cutTimes: [...DEFAULT_CUT_TIMES], finalCloseTime: DEFAULT_FINAL_CLOSE_TIME, timezone: DEFAULT_TIMEZONE };
}

export async function journeyTotals(db: Sql, journeyId: string): Promise<JourneyTotals> {
  return periodTotals(db, journeyId, null);
}

async function periodTotals(db: Sql, journeyId: string, since: Date | null): Promise<JourneyTotals> {
  const { rows: [row] } = await db.query<TotalsRow>(`SELECT
    cj.initial_cash_cents::text AS initial,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='cash') FROM public.received_payments
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS pay_cash,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='transfer') FROM public.received_payments
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS pay_transfer,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='other') FROM public.received_payments
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS pay_other,
    coalesce((SELECT sum(r.amount_cents) FILTER (WHERE p.method='cash') FROM public.received_payment_refunds r
      JOIN public.received_payments p ON p.id=r.payment_id WHERE p.journey_id=cj.id AND ($2::timestamptz IS NULL OR r.recorded_at > $2)),0)::text AS refund_cash,
    coalesce((SELECT sum(r.amount_cents) FILTER (WHERE p.method='transfer') FROM public.received_payment_refunds r
      JOIN public.received_payments p ON p.id=r.payment_id WHERE p.journey_id=cj.id AND ($2::timestamptz IS NULL OR r.recorded_at > $2)),0)::text AS refund_transfer,
    coalesce((SELECT sum(r.amount_cents) FILTER (WHERE p.method='other') FROM public.received_payment_refunds r
      JOIN public.received_payments p ON p.id=r.payment_id WHERE p.journey_id=cj.id AND ($2::timestamptz IS NULL OR r.recorded_at > $2)),0)::text AS refund_other,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='cash' AND kind='income') FROM public.finance_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS income_cash,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='transfer' AND kind='income') FROM public.finance_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS income_transfer,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='other' AND kind='income') FROM public.finance_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS income_other,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='cash' AND kind='expense') FROM public.finance_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS expense_cash,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='transfer' AND kind='expense') FROM public.finance_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS expense_transfer,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='other' AND kind='expense') FROM public.finance_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS expense_other,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='cash' AND kind='owner_contribution')
      FROM public.finance_movements WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS contribution_cash,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='transfer' AND kind='owner_contribution')
      FROM public.finance_movements WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS contribution_transfer,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='other' AND kind='owner_contribution')
      FROM public.finance_movements WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS contribution_other,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='cash' AND kind='owner_withdrawal')
      FROM public.finance_movements WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS owner_cash,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='transfer' AND kind='owner_withdrawal')
      FROM public.finance_movements WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS owner_transfer,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE method='other' AND kind='owner_withdrawal')
      FROM public.finance_movements WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS owner_other,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE kind='deposit') FROM public.cash_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS deposits,
    coalesce((SELECT sum(amount_cents) FILTER (WHERE kind='withdrawal') FROM public.cash_movements
      WHERE journey_id=cj.id AND ($2::timestamptz IS NULL OR recorded_at > $2)),0)::text AS withdrawals
    FROM public.cash_journeys cj WHERE cj.id=$1`, [journeyId, since?.toISOString() ?? null]);
  if (!row) throw journeyNotFound();
  const cash = n(row.pay_cash) - n(row.refund_cash) + n(row.income_cash) - n(row.expense_cash)
    + n(row.contribution_cash) - n(row.owner_cash) - n(row.deposits) + n(row.withdrawals);
  const transfer = n(row.pay_transfer) - n(row.refund_transfer) + n(row.income_transfer) - n(row.expense_transfer)
    + n(row.contribution_transfer) - n(row.owner_transfer);
  const other = n(row.pay_other) - n(row.refund_other) + n(row.income_other) - n(row.expense_other)
    + n(row.contribution_other) - n(row.owner_other);
  return { initialCashCents: since ? 0 : n(row.initial), cash, transfer, other };
}

function serializeCut(row: CutRow) {
  return {
    cutId: row.id, kind: row.kind, slotTime: row.slot_time, isManual: row.is_manual,
    countedCashCents: Number(row.counted_cash_cents), expectedCashCents: Number(row.expected_cash_cents),
    differenceCents: Number(row.difference_cents), justification: row.justification,
    withdrawnCashCents: Number(row.withdrawn_cash_cents), remainingCashCents: Number(row.remaining_cash_cents),
    status: row.status, recordedAt: row.recorded_at.toISOString(), actorName: row.actor_name
  };
}

async function listCuts(db: Sql, journeyId: string) {
  const { rows } = await db.query<CutRow>(`SELECT c.id,c.kind,c.slot_time,c.is_manual,c.counted_cash_cents::text,
    c.expected_cash_cents::text,c.difference_cents::text,c.justification,c.withdrawn_cash_cents::text,
    c.remaining_cash_cents::text,c.status,c.recorded_at,u.username AS actor_name
    FROM public.cash_cuts c JOIN public.users u ON u.id=c.actor_id
    WHERE c.journey_id=$1 ORDER BY c.recorded_at ASC,c.id ASC`, [journeyId]);
  return rows;
}

export class PostgresCashRepository {
  constructor(private readonly db: InventoryDb) {}

  async summary(journeyId: string) {
    const { rows: [journey] } = await this.db.query<JourneyRow>(`SELECT id,business_date::text,opened_at,closed_at,
      initial_cash_cents::text FROM public.cash_journeys WHERE id=$1`, [journeyId]);
    if (!journey) throw journeyNotFound();
    const cuts = await listCuts(this.db, journeyId);
    const lastCut = cuts.at(-1);
    const baseCashCents = lastCut ? Number(lastCut.remaining_cash_cents) : Number(journey.initial_cash_cents);
    const period = await periodTotals(this.db, journeyId, lastCut?.recorded_at ?? null);
    const full = await journeyTotals(this.db, journeyId);
    const currentSchedule = await schedule(this.db);
    const expectedCashCents = baseCashCents + period.cash;
    const { rows: [closure] } = await this.db.query(`SELECT id AS "closureId",counted_cash_cents AS "countedCashCents",
      expected_cash_cents AS "expectedCashCents",expected_transfer_cents AS "expectedTransferCents",
      expected_other_cents AS "expectedOtherCents",difference_cents AS "differenceCents",justification,
      status,recorded_at AS "recordedAt" FROM public.cash_closures WHERE journey_id=$1`, [journeyId]);
    return {
      journeyId: journey.id, businessDate: journey.business_date, openedAt: journey.opened_at.toISOString(),
      closedAt: journey.closed_at?.toISOString() ?? null, status: closure ? closure.status : "open",
      initialCashCents: Number(journey.initial_cash_cents),
      baseCashCents,
      expected: { cashCents: expectedCashCents, transferCents: full.transfer, otherCents: full.other },
      period: { from: lastCut?.recorded_at.toISOString() ?? journey.opened_at.toISOString(),
        cashSalesAndMovementsCents: period.cash },
      schedule: currentSchedule,
      cuts: cuts.map(serializeCut),
      closure: closure ? { ...closure, countedCashCents: Number(closure.countedCashCents),
        expectedCashCents: Number(closure.expectedCashCents), expectedTransferCents: Number(closure.expectedTransferCents),
        expectedOtherCents: Number(closure.expectedOtherCents), differenceCents: Number(closure.differenceCents) } : null
    };
  }

  async history(input: CashHistoryQuery) {
    const { rows } = await this.db.query(`SELECT cj.id AS "journeyId",cj.business_date::text AS "businessDate",
      cj.opened_at AS "openedAt",cj.closed_at AS "closedAt",cj.initial_cash_cents::text AS "initialCashCents",
      c.id AS "closureId",c.counted_cash_cents::text AS "countedCashCents",c.expected_cash_cents::text AS "expectedCashCents",
      c.difference_cents::text AS "differenceCents",c.status,c.justification,c.recorded_at AS "recordedAt",
      (SELECT count(*)::int FROM public.cash_cuts x WHERE x.journey_id=cj.id) AS "cutCount"
      FROM public.cash_journeys cj LEFT JOIN public.cash_closures c ON c.journey_id=cj.id
      ORDER BY cj.opened_at DESC,cj.id DESC LIMIT $1`, [input.limit]);
    return { items: rows.map(row => ({
      journeyId: row.journeyId, businessDate: row.businessDate, openedAt: row.openedAt.toISOString(),
      closedAt: row.closedAt?.toISOString() ?? null, initialCashCents: Number(row.initialCashCents),
      cutCount: Number(row.cutCount ?? 0),
      closure: row.closureId ? { closureId: row.closureId, countedCashCents: Number(row.countedCashCents),
        expectedCashCents: Number(row.expectedCashCents), differenceCents: Number(row.differenceCents),
        status: row.status, justification: row.justification, recordedAt: row.recordedAt.toISOString() } : null
    })) };
  }

  async movement(journeyId: string, input: CashMovementInput, actor: Actor) {
    return recordOperation(this.db, "cash.movement", input.operationId,
      [journeyId, input.kind, input.amountCents, input.reason], actor, async (db, device, at) => {
        await requireOpenJourney(db, journeyId);
        await db.query(`INSERT INTO public.cash_movements
          (id,journey_id,kind,amount_cents,reason,actor_id,device_id,session_id,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [input.operationId, journeyId, input.kind, input.amountCents,
          input.reason, actor.user.id, device, actor.sessionId, at]);
        return { journeyId, movementId: input.operationId, movementKind: input.kind,
          amountCents: input.amountCents };
      });
  }

  async cut(journeyId: string, input: CashCutInput, actor: Actor) {
    return recordOperation(this.db, "cash.cut", input.operationId,
      [journeyId, input.kind, input.slotTime ?? null, input.isManual, input.countedCashCents,
        input.remainingCashCents, input.justification ?? null], actor, async (db, device, at) => {
        const { rows: [journey] } = await db.query<JourneyRow>(`SELECT id,business_date::text,opened_at,closed_at,
          initial_cash_cents::text FROM public.cash_journeys WHERE id=$1 FOR UPDATE`, [journeyId]);
        if (!journey) throw journeyNotFound();
        if (journey.closed_at) throw conflict("CASH_JOURNEY_ALREADY_CLOSED", "La jornada ya fue cerrada");
        if (input.kind === "partial" && !input.isManual && input.slotTime) {
          const { rows: duplicate } = await db.query(
            `SELECT 1 FROM public.cash_cuts WHERE journey_id=$1 AND kind='partial'
              AND is_manual=false AND slot_time=$2 LIMIT 1`, [journeyId, input.slotTime]);
          if (duplicate.length > 0) {
            throw conflict("CASH_CUT_SLOT_ALREADY_REGISTERED", "Ya existe un corte programado para ese horario");
          }
        }
        const cuts = await listCuts(db, journeyId);
        const lastCut = cuts.at(-1);
        const baseCashCents = lastCut ? Number(lastCut.remaining_cash_cents) : Number(journey.initial_cash_cents);
        const period = await periodTotals(db, journeyId, lastCut?.recorded_at ?? null);
        const full = input.kind === "final" ? await journeyTotals(db, journeyId) : null;
        const expectedCashCents = baseCashCents + period.cash;
        const difference = input.countedCashCents - expectedCashCents;
        if (difference !== 0 && !input.justification) {
          throw conflict("CASH_DIFFERENCE_JUSTIFICATION_REQUIRED", "Registre la justificación del faltante o sobrante");
        }
        const withdrawnCashCents = input.countedCashCents - input.remainingCashCents;
        await db.query(`INSERT INTO public.cash_cuts (id,journey_id,kind,slot_time,is_manual,counted_cash_cents,
          expected_cash_cents,difference_cents,justification,withdrawn_cash_cents,remaining_cash_cents,status,
          actor_id,device_id,session_id,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'provisional',$12,$13,$14,$15)`,
        [input.operationId, journeyId, input.kind, input.slotTime ?? null, input.isManual, input.countedCashCents,
          expectedCashCents, difference, input.justification ?? null, withdrawnCashCents, input.remainingCashCents,
          actor.user.id, device, actor.sessionId, at]);
        if (input.kind === "final") {
          await db.query(`INSERT INTO public.cash_closures (id,journey_id,counted_cash_cents,expected_cash_cents,
            expected_transfer_cents,expected_other_cents,difference_cents,justification,status,actor_id,device_id,
            session_id,recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'provisional',$9,$10,$11,$12)
            ON CONFLICT (journey_id) DO NOTHING`,
          [input.operationId, journeyId, input.countedCashCents, expectedCashCents, full!.transfer, full!.other,
            difference, input.justification ?? null, actor.user.id, device, actor.sessionId, at]);
          await db.query("UPDATE public.cash_journeys SET closed_at=$2 WHERE id=$1 AND closed_at IS NULL", [journeyId, at]);
        }
        return {
          journeyId, cutId: input.operationId, cutKind: input.kind, slotTime: input.slotTime ?? null, isManual: input.isManual,
          expectedCashCents, countedCashCents: input.countedCashCents, differenceCents: difference,
          withdrawnCashCents, remainingCashCents: input.remainingCashCents, status: "provisional" as const,
          businessDate: journey.business_date,
          expectedTransferCents: full?.transfer ?? period.transfer, expectedOtherCents: full?.other ?? period.other
        };
      });
  }

  async close(journeyId: string, input: CashCloseInput, actor: Actor) {
    const result = await this.cut(journeyId, {
      operationId: input.operationId, kind: "final", isManual: true, countedCashCents: input.countedCashCents,
      remainingCashCents: 0, justification: input.justification
    }, actor);
    const ack = result.ack as Record<string, unknown>;
    return { ...result, ack: { ...ack, kind: "cash.close", closureId: ack.cutId, status: "provisional" as const } };
  }
}

export type CashRepository = Pick<PostgresCashRepository, "summary" | "history" | "movement" | "close" | "cut">;
