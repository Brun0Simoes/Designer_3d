import test from "node:test";
import assert from "node:assert/strict";
import { buildMaxNightResourceBudget, createHardwareDowngrade } from "../src/resource-budget.js";

test("createHardwareDowngrade records a deterministic downgrade event", () => {
  const downgrade = createHardwareDowngrade("colmap", "2800", "2400", "memory pressure");
  assert.equal(downgrade.stage, "colmap");
  assert.equal(downgrade.from, "2800");
  assert.equal(downgrade.to, "2400");
  assert.equal(downgrade.reason, "memory pressure");
  assert.match(downgrade.at, /^\d{4}-\d{2}-\d{2}T/);
});

test("buildMaxNightResourceBudget keeps CPU and memory under the safe ceiling", async () => {
  const budget = await buildMaxNightResourceBudget();
  assert.equal(budget.mode, "maximo-noturno");
  assert.ok(budget.cpuThreads >= 1);
  assert.ok(budget.cpuThreads <= 14);
  assert.ok(budget.cpuThreads <= budget.logicalThreads);
  assert.ok(budget.ramCapGb <= 24);
  assert.deepEqual(
    budget.colmapFallbackMaxImageSizes,
    budget.colmapFallbackMaxImageSizes.slice().sort((left, right) => right - left)
  );
});
