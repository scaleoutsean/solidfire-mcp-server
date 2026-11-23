import assert from "node:assert/strict";
import test from "node:test";

import { redactSensitiveValues } from "../src/redact.js";

test("redacts sensitive values recursively without changing result shape", () => {
  const input = {
    accounts: [
      {
        username: "fixture",
        initiatorSecret: "secret-1",
        targetSecret: "secret-2",
      },
    ],
    enabled: true,
  };

  assert.deepEqual(redactSensitiveValues(input), {
    accounts: [
      {
        username: "fixture",
        initiatorSecret: "<redacted>",
        targetSecret: "<redacted>",
      },
    ],
    enabled: true,
  });
});
