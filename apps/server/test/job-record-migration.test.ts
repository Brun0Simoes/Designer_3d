import test from "node:test";
import assert from "node:assert/strict";
import { migrateLoadedJobRecord } from "../src/job-record-migration.js";
import type { JobRecord } from "../src/types.js";

test("migrateLoadedJobRecord backfills legacy manifest and diagnostics defaults", async () => {
  const legacyJob = {
    id: "legacy-job",
    name: "Legacy",
    sceneType: "interior",
    status: "completed",
    currentStage: "Concluido",
    progress: {
      percent: 100,
      completedSteps: 12,
      totalSteps: 12,
      activeStep: 12
    },
    imageCount: 47,
    createdAt: "2026-04-13T00:00:00.000Z",
    updatedAt: "2026-04-13T00:00:00.000Z",
    startedAt: "2026-04-13T00:00:00.000Z",
    finishedAt: "2026-04-13T00:10:00.000Z",
    error: null,
    logs: [],
    inputDir: "E:/legacy/inputs",
    workspaceDir: "E:/legacy/workspace",
    artifactsDir: "E:/legacy/artifacts",
    uploadImages: [],
    diagnostics: {
      sceneType: "interior",
      qualityScore: 88,
      attemptedProfiles: ["quality"],
      activeProfile: "quality",
      recommendedMinimumImages: 60,
      summary: {
        totalImages: 47,
        analyzedImages: 47,
        averageMegapixels: 12,
        blurryImages: 0,
        darkImages: 0,
        lowContrastImages: 0,
        lowResolutionImages: 0,
        duplicateImages: 0
      },
      issues: [],
      recommendations: [],
      flaggedPhotos: [],
      failureCategory: null,
      failureReason: null,
      geometry: {
        referenceFrameConfidence: 0,
        removedComponents: 0,
        removedFaces: 0
      },
      fallbacks: {
        pipeline: null,
        faithful: null
      }
    },
    manifest: {
      type: "obj",
      objUrl: "/api/jobs/legacy-job/artifacts/model/texturedMesh.obj",
      mtlUrl: "/api/jobs/legacy-job/artifacts/model/texturedMesh.mtl",
      glbUrl: "/api/jobs/legacy-job/artifacts/model/texturedMesh.glb",
      downloadUrl: "/api/jobs/legacy-job/download/original",
      structuredSceneUrl: null,
      surfaceCloudUrl: null,
      generatedAt: "2026-04-13T00:10:00.000Z",
      fileName: "texturedMesh.obj"
    },
    zipPath: "E:/legacy/artifacts/original.zip"
  } as unknown as JobRecord;

  const migrated = await migrateLoadedJobRecord(legacyJob);
  assert.equal(migrated.manifest?.faithfulAsset.type, "mesh");
  assert.equal(migrated.manifest?.selectedCandidate, "meshroom-baseline");
  assert.equal(migrated.manifest?.artifactCandidates.length, 1);
  assert.equal(migrated.manifest?.viewerCompatibility.usesWebSafeTextures, true);
  assert.equal(migrated.diagnostics?.summary.coverageScore, 0);
  assert.equal(migrated.diagnostics?.summary.normalizedImages, 0);
  assert.equal(migrated.diagnostics?.renderability.selectedNonEmpty, true);
  assert.equal(migrated.diagnostics?.candidateDecisionReason, "Migrado de job legado sem avaliacao de candidatos.");
  assert.equal(migrated.diagnostics?.reportUrl, "/api/jobs/legacy-job/artifacts/model/quality-report.json");
});
