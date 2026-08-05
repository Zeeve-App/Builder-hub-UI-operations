import assert from "node:assert/strict";
import test from "node:test";

import { buildCastSignerCommandLines, optionalEnv } from "../lib/signer-mode.mjs";

test("private-key cast signer lines are the only supported signer form", () => {
  assert.deepEqual(buildCastSignerCommandLines(), ['  --private-key $PRIVATE_KEY']);
  assert.deepEqual(buildCastSignerCommandLines({ privateKeyVariable: "$MY_KEY" }), [
    "  --private-key $MY_KEY",
  ]);
});

test("optionalEnv keeps first non-empty value", () => {
  assert.equal(optionalEnv({ A: "", B: "value" }, ["A", "B"], "fallback"), "value");
  assert.equal(optionalEnv({}, ["A", "B"], "fallback"), "fallback");
});
