import test from "node:test";
import assert from "node:assert/strict";
import {
  decideInteriorColmapPublishMode,
  decideReferenceFramePublishMode,
  INTERIOR_POLICY_VERSION
} from "../src/pipeline-policy.js";
import type { JobDiagnostics } from "../src/types.js";

function diagnosticsWithColmap(patch: Partial<JobDiagnostics["colmap"]>, chunkValidRatio = 1): JobDiagnostics {
  return {
    sceneType: "interior",
    qualityScore: 92,
    reportUrl: null,
    attemptedProfiles: [],
    activeProfile: null,
    recommendedMinimumImages: 60,
    summary: {
      totalImages: 100,
      analyzedImages: 100,
      averageMegapixels: 12,
      blurryImages: 0,
      darkImages: 0,
      lowContrastImages: 0,
      lowResolutionImages: 0,
      duplicateImages: 0,
      normalizedImages: 100,
      coverageScore: 90,
      overlapScore: 86,
      sequenceScore: 88,
      keptImages: 78,
      auxiliaryImages: 18,
      discardedImages: 4,
      neutralFrameScore: 86,
      upwardFrameScore: 80,
      downwardFrameScore: 78,
      anchorContinuityScore: 84,
      reflectionPenalty: 10,
      occlusionPenalty: 8
    },
    issues: [],
    recommendations: [],
    flaggedPhotos: [],
    frames: [],
    framesUsedInSparse: [],
    framesUsedInDense: [],
    resourceBudget: null,
    policyVersion: INTERIOR_POLICY_VERSION,
    policySnapshot: null,
    chunkStats: {
      chunkSize: 24,
      overlap: 8,
      totalChunks: 5,
      validChunks: Math.round(5 * chunkValidRatio),
      invalidChunks: 5 - Math.round(5 * chunkValidRatio),
      validRatio: chunkValidRatio,
      mergedFrames: 90,
      coveredImageRatio: Math.max(chunkValidRatio, 0.9),
      salvageableChunks: Math.round(5 * chunkValidRatio),
      salvageableFrames: 90,
      salvageableImageRatio: Math.max(chunkValidRatio, 0.9),
      chunks: []
    },
    mergeConfidence: 0,
    publishMode: "rejected",
    confidenceLabel: "baixa",
    hardwareDowngrades: [],
    failureCategory: null,
    failureReason: null,
    colmap: {
      backend: "pycolmap",
      available: true,
      inputImages: 100,
      registeredImages: 94,
      registeredRatio: 0.94,
      pointCount: 36000,
      meanReprojectionError: 0.95,
      meanTrackLength: 4.1,
      meanObservationsPerRegImage: 900,
      sparsePath: "E:/fake/sparse/0",
      reason: null,
      ...patch
    },
    geometry: {
      referenceFrameConfidence: 0,
      removedComponents: 0,
      removedFaces: 0
    },
    fallbacks: {
      pipeline: null,
      faithful: null
    }
  };
}

test("decideInteriorColmapPublishMode accepts final geometry", () => {
  const result = decideInteriorColmapPublishMode(diagnosticsWithColmap({}));
  assert.equal(result.accepted, true);
  assert.equal(result.publishMode, "final");
});

test("decideInteriorColmapPublishMode publishes best-effort for useful partial geometry", () => {
  const result = decideInteriorColmapPublishMode(
    diagnosticsWithColmap(
      {
        registeredImages: 76,
        registeredRatio: 0.76,
        pointCount: 13000,
        meanReprojectionError: 1.35,
        meanTrackLength: 2.2,
        meanObservationsPerRegImage: 450
      },
      0.6
    )
  );
  assert.equal(result.accepted, true);
  assert.equal(result.publishMode, "best-effort");
});

test("decideInteriorColmapPublishMode allows best-effort when global map is strong but chunks are weak", () => {
  const diagnostics = diagnosticsWithColmap(
    {
      inputImages: 108,
      registeredImages: 103,
      registeredRatio: 0.9537,
      pointCount: 21522,
      meanReprojectionError: 1.1836,
      meanTrackLength: 3.1976,
      meanObservationsPerRegImage: 668.16
    },
    0.1428
  );
  diagnostics.chunkStats = {
    ...diagnostics.chunkStats!,
    coveredImageRatio: 0.28,
    salvageableChunks: 2,
    salvageableFrames: 41,
    salvageableImageRatio: 0.38
  };

  const result = decideInteriorColmapPublishMode(diagnostics);
  assert.equal(result.accepted, true);
  assert.equal(result.publishMode, "best-effort");
});

test("decideInteriorColmapPublishMode accepts best-effort when chunk coverage is useful despite low valid chunk count", () => {
  const diagnostics = diagnosticsWithColmap(
    {
      registeredImages: 79,
      registeredRatio: 0.79,
      pointCount: 14800,
      meanReprojectionError: 1.31,
      meanTrackLength: 2.7,
      meanObservationsPerRegImage: 465
    },
    0.2
  );
  diagnostics.chunkStats = {
    ...diagnostics.chunkStats!,
    coveredImageRatio: 0.48,
    salvageableChunks: 4,
    salvageableFrames: 64,
    salvageableImageRatio: 0.64
  };

  const result = decideInteriorColmapPublishMode(diagnostics);
  assert.equal(result.accepted, true);
  assert.equal(result.publishMode, "best-effort");
});

test("decideInteriorColmapPublishMode rejects geometry below best-effort", () => {
  const result = decideInteriorColmapPublishMode(
    diagnosticsWithColmap({
      registeredImages: 50,
      registeredRatio: 0.5,
      pointCount: 5000,
      meanReprojectionError: 2.4,
      meanObservationsPerRegImage: 120
    })
  );
  assert.equal(result.accepted, false);
  assert.equal(result.publishMode, "rejected");
});

test("decideReferenceFramePublishMode downgrades weak final frame to best-effort", () => {
  const result = decideReferenceFramePublishMode("interior", "final", {
    dominantAngle: 0,
    floorY: 0,
    ceilingY: 2.7,
    roomHeight: 2.7,
    source: "dominant-plane",
    confidence: 0.76
  });
  assert.equal(result.accepted, true);
  assert.equal(result.publishMode, "best-effort");
});
