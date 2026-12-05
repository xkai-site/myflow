import assert from "node:assert/strict";
import test from "node:test";
import { supportsNodeVersion } from "../src/pi-runtime.ts";

test("warmup requires Node.js 24.5.0 or newer", () => {
  for (const version of ["24.4.0", "24.4.9", "24.5.0-rc.1", "invalid"]) {
    assert.equal(supportsNodeVersion(version), false, version);
  }
  for (const version of ["24.5.0", "24.5.1", "24.10.0", "25.0.0"]) {
    assert.equal(supportsNodeVersion(version), true, version);
  }
});
