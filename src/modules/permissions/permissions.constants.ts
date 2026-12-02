export const BASE_ROLES = ["admin", "worker"] as const;

export type Role = (typeof BASE_ROLES)[number];
