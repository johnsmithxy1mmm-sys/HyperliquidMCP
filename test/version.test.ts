import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SERVER_VERSION } from "../src/server-core.js";

test("the version is 1.18.0 in all six places", () => {
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const lock = read("package-lock.json");
  const server = read("server.json");

  assert.deepEqual(
    [read("package.json").version, lock.version, lock.packages[""].version, server.version, server.packages[0].version, SERVER_VERSION],
    Array(6).fill("1.18.0"),
  );
});
