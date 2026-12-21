import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { paseoHostTarget } from "../src/paseo-client.js";

test("connects through the owner endpoint, or the listen address with the legacy credential", () => {
  const home = mkdtempSync(join(tmpdir(), "pbc-home-"));
  expect(paseoHostTarget({ listen: "127.0.0.1:6767", ownerEndpoint: "/run/p.sock" }, home)).toEqual(
    {
      connection: "unix:///run/p.sock",
    },
  );
  expect(paseoHostTarget({ listen: null }, home)).toBeNull();
  expect(paseoHostTarget({ listen: "127.0.0.1:6767" }, home)).toEqual({
    connection: "127.0.0.1:6767",
  });
  const token = "a".repeat(43);
  writeFileSync(join(home, "local-credential"), token + "\n");
  expect(paseoHostTarget({ listen: "127.0.0.1:6767" }, home)).toEqual({
    connection: "127.0.0.1:6767",
    legacyLocalCredential: token,
  });
});
