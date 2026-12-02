import { describe, expect, it } from "vitest";
import { argon2PasswordHasher } from "../src/modules/auth/password.js";

describe("argon2id", () => {
  it("genera un hash argon2id y verifica la contraseña correcta", async () => {
    const hash = await argon2PasswordHasher.hash("secreto-de-prueba");

    expect(hash.startsWith("$argon2id$")).toBe(true);
    await expect(argon2PasswordHasher.verify(hash, "secreto-de-prueba")).resolves.toBe(true);
    await expect(argon2PasswordHasher.verify(hash, "otra-clave")).resolves.toBe(false);
  });

  it("no produce el mismo hash para la misma contraseña", async () => {
    const first = await argon2PasswordHasher.hash("repetida");
    const second = await argon2PasswordHasher.hash("repetida");

    expect(first).not.toBe(second);
  });
});
