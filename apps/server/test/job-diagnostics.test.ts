import test from "node:test";
import assert from "node:assert/strict";
import { classifyMeshroomFailure } from "../src/job-diagnostics.js";

test("classifyMeshroomFailure detects GPS metadata issues", () => {
  const assessment = classifyMeshroomFailure(
    ["Unexpected value for gps reference in camera metadata."],
    null
  );

  assert.equal(assessment.category, "camera-metadata");
  assert.equal(assessment.retryableWithSafeProfile, false);
});

test("classifyMeshroomFailure marks dense reconstruction issues as retryable", () => {
  const assessment = classifyMeshroomFailure(
    ["Depth map fusion gives an empty result."],
    null
  );

  assert.equal(assessment.category, "dense-reconstruction");
  assert.equal(assessment.retryableWithSafeProfile, true);
});

test("classifyMeshroomFailure marks missing photographic texturing as retryable", () => {
  const assessment = classifyMeshroomFailure(
    [],
    "Texturizacao do Meshroom nao gerou OBJ/MTL com textura fotografica valida."
  );

  assert.equal(assessment.category, "texturing");
  assert.equal(assessment.retryableWithSafeProfile, true);
});
