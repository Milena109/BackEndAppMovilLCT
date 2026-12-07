export const BASE_ROLES = ["admin", "worker"] as const;

export type Role = (typeof BASE_ROLES)[number];

export const ROLE_NAMES: Record<Role, string> = {
  admin: "Administrador",
  worker: "Trabajador"
};

/**
 * Catálogo de permisos derivado de las reglas aprobadas en AGENTS.md §4.
 * El grupo admin recibe todos los permisos; el grupo worker recibe el
 * subconjunto predeterminado. Es la fuente única de verdad de los permisos
 * base por rol; los ajustes individuales se guardan en `user_permissions`.
 */
export const PERMISSIONS = [
  "sales.create",
  "sales.read.own",
  "sales.read.all",
  "sales.payments.refund",
  "products.read",
  "products.manage",
  "inventory.read",
  "inventory.entry.create",
  "inventory.waste.create",
  "inventory.adjust",
  "inventory.cost.write",
  "inventory.cost.read",
  "expenses.create",
  "other_income.create",
  "cash.open",
  "cash.close",
  "cash.read.jornada",
  "orders.create",
  "orders.read",
  "cancellations.request",
  "cancellations.authorize",
  "reports.general",
  "reports.economic",
  "users.manage",
  "permissions.manage",
  "devices.manage",
  "backups.manage",
  "audit.read"
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  "sales.create": "Registrar ventas",
  "sales.read.own": "Consultar sus propias ventas",
  "sales.read.all": "Consultar ventas de otros trabajadores",
  "sales.payments.refund": "Registrar devoluciones de cobros sin venta",
  "products.read": "Consultar productos, categorías y precios",
  "products.manage": "Crear, editar y desactivar productos y categorías",
  "inventory.read": "Consultar inventario disponible",
  "inventory.entry.create": "Registrar entradas de productos terminados",
  "inventory.waste.create": "Registrar daños, caducidades y pérdidas",
  "inventory.adjust": "Realizar ajustes correctivos de inventario",
  "inventory.cost.write": "Registrar costos de nuevas entradas de inventario",
  "inventory.cost.read": "Consultar costos y valoración de inventario",
  "expenses.create": "Registrar gastos y otros ingresos autorizados",
  "other_income.create": "Registrar otros ingresos autorizados",
  "cash.open": "Abrir la jornada de caja",
  "cash.close": "Cerrar la jornada de caja",
  "cash.read.jornada": "Consultar movimientos de la jornada compartida",
  "orders.create": "Registrar pedidos internos anticipados autorizado",
  "orders.read": "Consultar pedidos internos y calendario de entregas",
  "cancellations.request": "Solicitar anulación de ventas confirmadas",
  "cancellations.authorize": "Autorizar anulaciones confirmadas",
  "reports.general": "Consultar reportes generales",
  "reports.economic": "Consultar ganancias y reportes económicos",
  "users.manage": "Gestionar usuarios",
  "permissions.manage": "Gestionar permisos de usuarios",
  "devices.manage": "Consultar y revocar dispositivos autorizados",
  "backups.manage": "Administrar respaldos y restauraciones",
  "audit.read": "Consultar historial de auditoría"
};

const WORKER_PERMISSIONS: readonly Permission[] = [
  "sales.create",
  "sales.read.own",
  "products.read",
  "inventory.read",
  "inventory.entry.create",
  "inventory.waste.create",
  "expenses.create",
  "other_income.create",
  "cash.open",
  "cash.close",
  "cash.read.jornada",
  "orders.create",
  "cancellations.request"
];

const ADMIN_PERMISSIONS: readonly Permission[] = PERMISSIONS;

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin: ADMIN_PERMISSIONS,
  worker: WORKER_PERMISSIONS
};

export function isRole(value: string): value is Role {
  return (BASE_ROLES as readonly string[]).includes(value);
}

export function isPermission(value: string): value is Permission {
  return (PERMISSIONS as readonly string[]).includes(value);
}
