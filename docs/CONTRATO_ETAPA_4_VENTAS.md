# Etapa 4 — ventas conectadas y conciliación de cobros

Prefijo `/api/v1`. Todas las rutas siguientes requieren `Authorization: Bearer <accessToken>`, responden JSON y usan `Cache-Control: no-store`. Los importes USD se transmiten como enteros JSON en centavos. `recordedAt` es del servidor, en ISO 8601 UTC; `businessDate` es `YYYY-MM-DD` en `America/Guayaquil`. `receivedAt` es el instante declarado por el cliente, no sustituye la fecha de registro ni determina la jornada. Los objetos de entrada son estrictos: no enviar campos adicionales.

## Rutas

| Método y ruta | Permiso | Entrada / respuesta exitosa |
|---|---|---|
| `GET /cash/journeys/current` | `cash.read.jornada` | `200 { journey: null }` o `200 { journey: { journeyId, status: "open", businessDate, openedAt } }`. Solo identificación operativa, no totales ni movimientos. |
| `POST /cash/journeys` | `cash.open` | `{ operationId, initialCashCents }`. Efectivo inicial entre 0 y `Number.MAX_SAFE_INTEGER`. ACK de apertura. |
| `POST /sales/quote` | `sales.create` + `products.read` | `{ items: [{ productId, quantity }] }` → `200 { items: QuoteLine[], totalCents }`. Solo valida/cotiza precios vigentes, no reserva ni valida disponibilidad de existencias. |
| `POST /sales/payments` | `sales.create` | `{ operationId, journeyId, method, amountCents, receivedAt }`. ACK `payment.receive`. `receivedAt` admite `YYYY-MM-DDTHH:mm:ssZ` o `YYYY-MM-DDTHH:mm:ss.sssZ`; se devuelve normalizado a milisegundos. |
| `GET /sales/payments?limit=30&before=<paymentId>` | `sales.read.all` o `sales.read.own` | `200 { items: ReceivedPayment[], nextCursor: string \| null }`. Misma paginación y alcance por actor que ventas. |
| `GET /sales/payments/:paymentId` | Igual que el listado de cobros | `200` con los campos de `ReceivedPayment` y `refunds: Refund[]` en orden ascendente por registro y UUID. |
| `POST /sales/payments/:paymentId/refunds` | Rol `admin` y `sales.payments.refund` | `{ operationId, amountCents, reason }`. ACK `payment.refund`. `reason` de 1 a 500 caracteres tras recortar espacios. No enviar método: se hereda del cobro. |
| `POST /sales` | `sales.create` | `{ operationId, journeyId, paymentId, items: [{ productId, quantity, priceVersion }], totalCents }`. ACK `sale.create`. |
| `GET /commercial/acks/:operationId` | Actor y dispositivo originales activos | `200` con el ACK original de apertura, cobro, venta o devolución. No requiere conservar el permiso de escritura ni concede acceso al detalle. |
| `GET /sales?limit=30&before=<saleId>` | `sales.read.all` o `sales.read.own` | `200 { items: SaleSummary[], nextCursor: string \| null }`. `limit` opcional de 1 a 100. `before` opcional, pasar `nextCursor` de la página anterior. Orden descendente por registro y UUID; un cursor inexistente/fuera de alcance produce página vacía. No es cursor de sincronización. |
| `GET /sales/:saleId` | Igual que el listado | `200` con los campos de `SaleSummary` y `items: SaleLine[]`. |

- `operationId`: UUID v4 generado por el cliente por operación de escritura. El backend obtiene actor y dispositivo de la sesión; no enviarlos en el cuerpo.
- Carritos: 1–20 productos distintos, 1–10 000 unidades enteras por producto. `priceVersion` es el entero positivo de catálogo devuelto en la cotización. La cotización se recalcula al confirmar: no es una reserva ni un token que congela precios.
- Registrar solo dinero **ya recibido**. Métodos `cash`, `transfer`, `other`; solo `cash` representa efectivo físico. Cobros y devoluciones admiten de 1 a `Number.MAX_SAFE_INTEGER` centavos. La escritura del cobro y su ACK se confirman en su propia transacción: no crea venta, no consulta ni reserva stock y no congela precio ni carrito.
- Resolver por `paymentId` después de confirmar el ACK del cobro. El actor puede resolver sus propios cobros; para resolver cobros ajenos se requiere además rol `admin` y `sales.read.all`. La venta debe pertenecer a la misma jornada. Se permiten carritos distintos del original, pero el total vigente del servidor debe ser **exactamente** el saldo (importe recibido menos devolución acumulada). No se cobra diferencia ni se absorbe excedente. Al confirmar, stock, venta, vínculo único y ACK se escriben atómicamente. Un rechazo no altera el cobro previo.
- El administrador registra **una devolución ya efectuada por fuera de la API**, en el mismo método y jornada del cobro, por todo o parte del saldo, solo mientras no exista venta. No es una autorización previa ni desembolsa dinero; coordinar manualmente para no devolver fuera del sistema mientras otra persona confirma la venta. La serialización protege los registros PostgreSQL, no el acto físico o bancario. No cambia inventario.
- Se requiere la jornada común abierta para nuevas escrituras de cobro, venta o devolución. No se abre una jornada desde la venta, no se abre una por dispositivo y la medianoche no hace rotar la jornada. Si otro dispositivo ya abrió caja, consultar `/cash/journeys/current`; no repetir la apertura con otro UUID.
- **Sin bypass:** para operaciones nuevas no enviar `payment` embebido ni omitir `paymentId`, tampoco desde móvil. La forma antigua, con o sin `payment`, solo reproduce un ACK histórico idéntico; sin ACK devuelve `409 PAYMENT_REQUIRED`. `paymentId` y `payment` juntos devuelven `400`. El historial anterior (incluidas ventas sin cobro) sigue legible; no se convierten en cobros nuevos.

### Tipos de respuesta

```ts
type Pack = {
  kind: "unit" | "promotion";
  packQuantity: number;
  packPriceCents: number;
  count: number;
};
type QuoteLine = {
  productId: string;
  productCode: string;
  productName: string;
  quantity: number;
  priceVersion: number;
  unitPriceCents: number; // Precio base, no precio unitario prorrateado.
  subtotalCents: number;
  breakdown: Pack[]; // Precios y cantidades realmente aplicados.
};
type Payment = {
  id: string;
  journeyId: string;
  actorId: string;
  recordedAt: string;
  method: "cash" | "transfer" | "other";
  amountCents: number;
};
type ReceivedPayment = {
  paymentId: string;
  journeyId: string;
  actorId: string;
  deviceId: string;
  sessionId: string;
  receivedAt: string;
  recordedAt: string;
  method: Payment["method"];
  amountCents: number;
  refundedCents: number;
  balanceCents: number;
  saleId: string | null;
  status: "pending" | "partially_refunded" | "refunded" | "resolved";
};
type Refund = {
  refundId: string;
  actorId: string;
  deviceId: string;
  sessionId: string;
  recordedAt: string;
  method: Payment["method"];
  amountCents: number;
  reason: string;
};
type SaleSummary = {
  saleId: string;
  journeyId: string;
  actorId: string;
  recordedAt: string;
  totalCents: number;
  payment: Payment | null;
};
type Exact = { numerator: string; denominator: string };
type SaleLine = QuoteLine & {
  movementId: string;
  historicalCost?:
    | { status: "known"; exactUnitCost10000: Exact; exactTotalCost10000: Exact }
    | { status: "provisional"; exactUnitCost10000: null; exactTotalCost10000: null };
};
type Ack = {
  status: "confirmed";
  operationId: string;
  recordedAt: string;
  journeyId: string;
} & (
  | { kind: "cash.open"; businessDate: string }
  | { kind: "sale.create"; saleId: string; totalCents: number; paymentId?: string }
  | { kind: "payment.receive"; paymentId: string; amountCents: number; method: Payment["method"]; receivedAt: string }
  | { kind: "payment.refund"; paymentId: string; refundId: string; amountCents: number; method: Payment["method"] }
);
```

En cada alta, el UUID de esa operación se devuelve como `journeyId`, `saleId`, `paymentId` o `refundId`, respectivamente: son UUID distintos entre operaciones secuenciales. Todo ACK nuevo de venta incluye `paymentId` (opcional solo para el historial). En `SaleSummary.payment.amountCents` se muestra el importe **aplicado a la venta**; consultar el cobro para bruto, devoluciones y neto. `balanceCents` es el neto incluso tras resolver: no representa dinero aún utilizable. Estado derivado: `resolved` si hay venta; si no, `refunded` si el saldo es cero; `partially_refunded` si hubo devolución y queda saldo; `pending` si no hubo devolución. Las lecturas de detalle no mutan el cobro ni su historial.

Las líneas se devuelven ordenadas por UUID de producto. `sales.read.all` permite ver todas las ventas/cobros; con solo `sales.read.own`, se ven únicamente los del actor. `historicalCost` solo se incluye en el detalle de venta con `inventory.cost.read`. Las fracciones expresan unidades de **1/10 000 de dólar** sin redondear; el costo provisional es desconocido, no cero. La venta conserva el snapshot al confirmar, aun si luego cambia catálogo o inventario. Resolver un costo provisional en el historial de ventas exigirá una corrección auditada, no una reescritura silenciosa.

**Compatibilidad inventario:** `GET /inventory/products/:productId/movements` puede devolver `kind: "sale"`; es un nuevo valor **de lectura** del ledger, no es un tipo aceptado en el POST de inventario. Actualizar el validador y la etiqueta del cliente antes de consumir movimientos de productos vendidos.

## Reintento, conflictos y frontend

- Una escritura inicial devuelve **201** con ACK. El mismo UUID con el mismo actor, dispositivo y contenido canónico devuelve **200** con el ACK previo, incluso si cambió el precio o la sesión se renovó en el mismo dispositivo. Reordenar líneas no cambia la identidad. El POST siempre exige permiso de escritura vigente.
- Ante timeout, pérdida de respuesta o error transitorio, conservar payload y UUID; repetirlo o consultar el ACK autenticado. Solo marcar confirmado tras recibir `status: "confirmed"` con el UUID esperado. Un `404 ACK_NOT_FOUND` no demuestra que no haya una petición en curso. No generar otro UUID para repetir una operación de resultado desconocido.
- El cliente debe conservar primero el cobro, UUID y payload en almacenamiento local transaccional (SQLCipher en modo completo; SQLite solo demo ficticia). Reintentar el cobro hasta ACK y luego intentar venta con su propio UUID. Ante rechazo definitivo de venta, conservar el cobro, volver a cotizar y usar un nuevo UUID de venta si cambia el contenido; ante estado desconocido, primero resolver el ACK de la operación original. No migrar automáticamente ventas legadas de resultado desconocido a cobros nuevos: reconciliar la evidencia antes para evitar registrar dos veces dinero real.
- Error estándar `{ error: { code, message, details? } }`. `400 VALIDATION_ERROR`: corregir esquema. `401`: sesión; `403 FORBIDDEN` o `ACTIVE_DEVICE_REQUIRED`: autorización. `404 PRODUCT_NOT_FOUND`: inexistente o inactivo; `404 SALE_NOT_FOUND` / `PAYMENT_NOT_FOUND`: inexistente o fuera de alcance; `404 ACK_NOT_FOUND`: sin ACK accesible para ese actor/dispositivo.
- Conflictos `409`: `PAYMENT_REQUIRED` → registrar o recuperar el cobro durable; `PAYMENT_AMOUNT_MISMATCH` → cotizar un carrito compatible o revisar devolución con administración; `PAYMENT_ALREADY_RESOLVED` / `PAYMENT_FULLY_REFUNDED` → consultar historial, no insistir; `PAYMENT_JOURNEY_MISMATCH` → revisar jornada; `REFUND_EXCEEDS_BALANCE` → actualizar detalle y revisar saldo antes de repetir cualquier acción real.
- Otros `409`: `PRICE_VERSION_CONFLICT` o `SALE_TOTAL_MISMATCH` → volver a cotizar y pedir nueva confirmación; `INSUFFICIENT_STOCK` o `INVENTORY_LIMIT` → revisar existencias; `CASH_JOURNEY_NOT_OPEN` o `CASH_JOURNEY_ALREADY_OPEN` → consultar jornada; `OPERATION_UUID_CONFLICT` → detener el reintento, no ocultar la colisión generando otro UUID. Un rechazo no guarda una venta o devolución parcial ni emite ACK.

## Alcance y despliegue

- Despliegue coordinado: respaldar según política, detener instancias con el contrato anterior, aplicar en orden `20261207120000000_direct_sales.ts` (si falta) y `20261207130000000_sale_reconciliation.ts`, verificar permisos efectivos y habilitar solo el cliente actualizado. Usar la infraestructura PostgreSQL existente; la app requiere `SELECT`/`INSERT` acotados en los nuevos registros y en la columna `sales.received_payment_id`, además de sus permisos previos (matriz de prueba en `integration/config.ts`). `sale_payments` queda solo lectura para el backend. No requieren `UPDATE` ni `DELETE` sobre el historial comercial. No revertir automáticamente: el esquema preserva evidencia y el binario anterior no puede insertar ventas nuevas después del cambio.
- Contabilidad futura: considerar `sale_payments` únicamente para cobros legados; sumar una vez `received_payments` y restar `received_payment_refunds` por método heredado. El vínculo de venta no es otro movimiento de caja/ingreso; no sumar también el objeto `SaleSummary.payment`. Los registros nuevos y legados no se copian entre tablas.
- No hay pasarela, desembolso, pagos divididos, abonos, crédito, cobro posterior de ventas legadas, anulación de venta confirmada, cierre, arqueo ni reportes de caja. Sin cierre no se abre otra jornada por API. No se acepta stock negativo por esta ruta; sync bidireccional, aceptación de ventas offline y tratamiento de jornadas cerradas quedan fuera.
- SQLCipher corresponde al cliente en modo completo y no se implementó ni verificó aquí. Este cambio no agrega cifrado de servidor ni certifica el cifrado en reposo de PostgreSQL.
