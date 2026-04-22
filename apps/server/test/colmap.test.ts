import test from "node:test";
import assert from "node:assert/strict";
import {
  isRetryableColmapFailure,
  summarizeColmapFailureOutput,
  tryParseJsonObject
} from "../src/colmap.js";

test("tryParseJsonObject returns the last JSON payload from noisy COLMAP output", () => {
  const payload = tryParseJsonObject(
    [
      "I20260417 feature_extraction.cc:506] === Feature extraction ===",
      "{\"status\":\"partial\",\"reason\":\"old\"}",
      "I20260417 mapper.cc:710] Keeping successful reconstruction",
      "{\"status\":\"ok\",\"registeredImages\":108}"
    ].join("\n")
  );

  assert.deepEqual(payload, {
    status: "ok",
    registeredImages: 108
  });
});

test("summarizeColmapFailureOutput keeps only relevant failure tail", () => {
  const stderr = `${"I20260417 feature log\n".repeat(500)}F20260417 colmap.cc:77] Check failed: CUDA out of memory`;
  const summary = summarizeColmapFailureOutput("", stderr, 3221226505);

  assert.match(summary, /Check failed/);
  assert.match(summary, /out of memory/);
  assert.ok(summary.length < 300);
});

test("isRetryableColmapFailure retries native COLMAP crashes without a JSON payload", () => {
  assert.equal(isRetryableColmapFailure("O processo do COLMAP encerrou sem retornar metricas validas", false), true);
  assert.equal(isRetryableColmapFailure("No images with matches found", false), false);
  assert.equal(isRetryableColmapFailure("A validacao geometrica excedeu a memory", true), true);
});
