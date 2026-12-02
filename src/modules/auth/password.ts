import { Algorithm, hash, verify } from "@node-rs/argon2";

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hashValue: string, password: string): Promise<boolean>;
}

const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1
} as const;

/**
 * Implementación obligatoria de Argon2id (AGENTS.md §7).
 * Nunca se almacena la contraseña en texto plano.
 */
export const argon2PasswordHasher: PasswordHasher = {
  hash(password) {
    return hash(password, ARGON2_OPTIONS);
  },
  async verify(hashValue, password) {
    try {
      return await verify(hashValue, password);
    } catch {
      return false;
    }
  }
};
