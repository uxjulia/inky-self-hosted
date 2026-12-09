import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(path.join(tmpdir(), "inky-optimizer-fonts-"));
try {
  execFileSync(path.join(root, "frontend/node_modules/.bin/tsc"), [
    path.join(root, "frontend/src/optimizerFontPreference.ts"),
    "--target",
    "ES2022",
    "--module",
    "commonjs",
    "--skipLibCheck",
    "--outDir",
    temporary
  ]);
  const require = createRequire(import.meta.url);
  const { resolveRemoveFonts, readRemoveFontsPreference } = require(path.join(temporary, "optimizerFontPreference.js"));
  const { DEVICE_TARGETS, deviceTargetDefinition, isDeviceTarget } = require(
    path.join(temporary, "deviceTargets.js")
  );

  assert.deepEqual(Object.fromEntries(Object.values(DEVICE_TARGETS).map(({ id }) => [id, resolveRemoveFonts(id, null)])), {
    x3: true,
    x4: true,
    "x4-pro": false,
    "x4-classic": false,
    sticky: false,
    picco: false,
    eego_a4: false,
    "metalio-eink4-plus": false
  });
  assert.deepEqual(deviceTargetDefinition("x4-pro").profile, deviceTargetDefinition("x4").profile);
  assert.deepEqual(deviceTargetDefinition("metalio-eink4-plus").profile, {
    width: 1216,
    height: 684,
    displayLabel: "684 × 1216 display"
  });
  assert.equal(isDeviceTarget("metalio-eink4-plus"), true);
  assert.equal(isDeviceTarget("x4-pro"), true);
  assert.equal(isDeviceTarget("constructor"), false);

  for (const preference of [false, true, null]) {
    const saved = JSON.parse(JSON.stringify({ remove_fonts: preference, font_preference_version: 1 }));
    assert.equal(readRemoveFontsPreference(saved), preference);
    if (preference !== null) {
      for (const { id } of Object.values(DEVICE_TARGETS)) assert.equal(resolveRemoveFonts(id, preference), preference);
    }
  }
  assert.equal(readRemoveFontsPreference({ remove_fonts: false }), false);
  assert.equal(readRemoveFontsPreference({ remove_fonts: true }), null);
  assert.equal(readRemoveFontsPreference({ remove_fonts: "true", font_preference_version: 1 }), null);
  assert.equal(readRemoveFontsPreference(null), null);

  console.log("Optimizer font defaults, overrides, persisted choices and legacy settings passed");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
