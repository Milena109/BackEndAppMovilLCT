/**
 * Parámetros aprobados para P-03 / B02 (autenticación y sesiones).
 * Estos límites base pueden pasar a configuración administrativa en una
 * etapa posterior (B02-R12), pero aquí se fijan como valores por defecto.
 */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutos (P-03)
export const REFRESH_TOKEN_TTL_DAYS = 30; // máximo de la familia (P-03)
export const MAX_FAILED_LOGIN_ATTEMPTS = 10; // B02-R11
export const LOCK_MINUTES = 15;
export const REFRESH_TOKEN_BYTES = 48;
export const MAX_USER_AGENT_LENGTH = 512;
export const MAX_IP_LENGTH = 64;

export const AUTH_EVENTS = {
  loginSuccess: "login_success",
  loginFailure: "login_failure",
  loginBlocked: "login_blocked",
  refreshSuccess: "refresh_success",
  refreshFailure: "refresh_failure",
  refreshReuse: "refresh_reuse_detected",
  logout: "logout",
  sessionRevoked: "session_revoked",
  deviceRevoked: "device_revoked"
} as const;
