import type { Role } from "../permissions/permissions.constants.js";

export type AuthenticatedUser = {
  id: string;
  username: string;
  role: Role;
  permissions: string[];
};
