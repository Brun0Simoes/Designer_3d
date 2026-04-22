import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateColmapAcceptance,
  evaluatePhotoAcceptance,
  evaluateReferenceFrameAcceptance
} from "../src/acceptance-gate.js";
import { INTERIOR_POLICY_VERSION } from "../src/pipeline-policy.js";
import type { JobDiagnostics } from "../src/types.js";

function createDiagnostics(): JobDiagnostics {
  return {
    sceneType: "interior",
    qualityScore: 96,
    reportUrl: null,
    attemptedProfiles: ["quality"],
    activeProfile: "quality",
    recommendedMinimumImages: 60,
    summary: {
      totalImages: 100,
      analyzedImages: 100,
      averageMegapixels: 16.1,
      blurryImages: 0,
      darkImages: 0,
      lowContrastImages: 0,
      lowResolutionImages: 0,
      duplicateImages: 0,
      normalizedImages: 100,
      coverageScore: 90,
      overlapScore: 88,
      sequenceScore: 86,
      keptImages: 78,
      auxiliaryImages: 18,
      discardedImages: 4,
      neutralFrameScore: 88,
      upwardFrameScore: 80,
      downwardFrameScore: 78,
      anchorContinuityScore: 86,
      reflectionPenalty: 12,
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
    chunkStats: null,
    mergeConfidence: 0.94,
    publishMode: "final",
    confidenceLabel: "alta",
    hardwareDowngrades: [],
    failureCategory: null,
    failureReason: null,
    colmap: {
      backend: "pycolmap",
      available: true,
      inputImages: 100,
      registeredImages: 95,
      registeredRatio: 0.95,
      pointCount: 40000,
      meanReprojectionError: 0.92,
      meanTrackLength: 4.2,
      meanObservationsPerRegImage: 1500,
      sparsePath: "E:/fake/sparse/0",
      reason: null
    },
    geometry: {
      referenceFrameConfidence: 0.91,
      removedComponents: 10,
      removedFaces: 400
    },
    fallbacks: {
      pipeline: null,
      faithful: "splat indisponivel -> mesh"
    }
  };
}

test("evaluatePhotoAcceptance rejects low coverage inputs", () => {
  const diagnostics = createDiagnostics();
  diagnostics.summary.coverageScore = 60;
  const result = evaluatePhotoAcceptance(diagnostics);
  assert.equal(result.accepted, false);
  assert.equal(result.category, "photo-gate");
});

test("evaluateColmapAcceptance rejects weak interior geometry", () => {
  const diagnostics = createDiagnostics();
  diagnostics.colmap.registeredRatio = 0.9;
  diagnostics.colmap.meanReprojectionError = 2.1;
  const result = evaluateColmapAcceptance("interior", diagnostics);
  assert.equal(result.accepted, false);
  assert.equal(result.category, "geometry-gate");
});

test("evaluateReferenceFrameAcceptance rejects low-confidence interior frames", () => {
  const result = evaluateReferenceFrameAcceptance("interior", {
    dominantAngle: 0,
    floorY: 0,
    ceilingY: 2.6,
    roomHeight: 2.6,
    source: "dominant-plane",
    confidence: 0.6
  });
  assert.equal(result.accepted, false);
  assert.equal(result.category, "reference-frame");
});
