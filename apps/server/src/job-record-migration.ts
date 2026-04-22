import { join } from "node:path";
import { pathExists, readJsonFile } from "./fs-utils.js";
import { normalizeJobDiagnostics } from "./photo-analysis.js";
import type { ArtifactCandidate, JobManifest, JobRecord, MeshAsset, ViewerCompatibility } from "./types.js";

function toMeshAsset(manifest: Partial<JobManifest> | null): MeshAsset | null {
  if (!manifest?.objUrl) {
    return null;
  }

  return {
    type: "mesh",
    objUrl: manifest.objUrl,
    mtlUrl: manifest.mtlUrl ?? null,
    glbUrl: manifest.glbUrl ?? null,
    fileName: manifest.fileName ?? "model.obj"
  };
}

function defaultCandidate(realAsset: MeshAsset): ArtifactCandidate {
  return {
    id: "meshroom-baseline",
    label: "Meshroom baseline",
    type: "mesh",
    selected: true,
    publishable: true,
    reason: "Migrado de manifest legado sem avaliacao de candidatos.",
    metrics: {
      faces: 0,
      texturedFaces: 0,
      interiorFaces: 0,
      exteriorFaces: 0,
      textureCount: realAsset.mtlUrl ? 1 : 0,
      maxTextureSide: 0,
      largestTextureBytes: 0,
      webSafe: true,
      renderable: true,
      score: 0
    }
  };
}

function defaultViewerCompatibility(): ViewerCompatibility {
  return {
    webTextureLimit: 8192,
    maxTextureSide: 0,
    usesWebSafeTextures: true,
    faithfulRenderable: true,
    fallbackReason: null
  };
}

function normalizeManifest(job: JobRecord, manifest: JobManifest | null): JobManifest | null {
  if (!manifest) {
    return null;
  }

  const faithfulAsset =
    manifest.faithfulAsset ??
    toMeshAsset(manifest) ?? {
      type: "mesh" as const,
      objUrl: manifest.objUrl,
      mtlUrl: manifest.mtlUrl ?? null,
      glbUrl: manifest.glbUrl ?? null,
      fileName: manifest.fileName ?? "model.obj"
    };

  const realAsset = manifest.realAsset ?? toMeshAsset(manifest) ?? (faithfulAsset.type === "mesh" ? faithfulAsset : faithfulAsset.fallbackMesh);
  if (!realAsset) {
    return null;
  }

  return {
    type: "obj",
    faithfulAsset:
      faithfulAsset.type === "splat"
        ? {
            ...faithfulAsset,
            viewerUrl: faithfulAsset.viewerUrl ?? null
          }
        : faithfulAsset,
    realAsset,
    cleanAsset: {
      glbUrl: manifest.cleanAsset?.glbUrl ?? null,
      structuredSceneUrl: manifest.cleanAsset?.structuredSceneUrl ?? manifest.structuredSceneUrl ?? null,
      fileName: manifest.cleanAsset?.fileName ?? null
    },
    artifactCandidates: manifest.artifactCandidates ?? [defaultCandidate(realAsset)],
    selectedCandidate: manifest.selectedCandidate ?? "meshroom-baseline",
    qualityReportUrl:
      manifest.qualityReportUrl ?? `/api/jobs/${job.id}/artifacts/model/quality-report.json`,
    textureReportUrl: manifest.textureReportUrl ?? null,
    visualReportUrl: manifest.visualReportUrl ?? null,
    viewerCompatibility: manifest.viewerCompatibility ?? defaultViewerCompatibility(),
    referenceFrame: manifest.referenceFrame ?? null,
    publishMode: manifest.publishMode ?? "final",
    confidenceLabel: manifest.confidenceLabel ?? "media",
    objUrl:
      faithfulAsset.type === "mesh"
        ? faithfulAsset.objUrl
        : faithfulAsset.fallbackMesh?.objUrl ?? realAsset.objUrl,
    mtlUrl:
      faithfulAsset.type === "mesh"
        ? faithfulAsset.mtlUrl
        : faithfulAsset.fallbackMesh?.mtlUrl ?? realAsset.mtlUrl,
    glbUrl:
      faithfulAsset.type === "mesh"
        ? faithfulAsset.glbUrl
        : faithfulAsset.fallbackMesh?.glbUrl ?? realAsset.glbUrl,
    downloadUrl: manifest.downloadUrl ?? `/api/jobs/${job.id}/download/original`,
    structuredSceneUrl: manifest.cleanAsset?.structuredSceneUrl ?? manifest.structuredSceneUrl ?? null,
    surfaceCloudUrl: manifest.surfaceCloudUrl ?? null,
    generatedAt: manifest.generatedAt ?? job.finishedAt ?? job.updatedAt,
    fileName:
      faithfulAsset.type === "mesh"
        ? faithfulAsset.fileName
        : faithfulAsset.fallbackMesh?.fileName ?? realAsset.fileName
  };
}

export async function migrateLoadedJobRecord(job: JobRecord): Promise<JobRecord> {
  const diagnostics = normalizeJobDiagnostics(job.diagnostics, job.sceneType, job.imageCount);
  const manifestPath = join(job.artifactsDir, "model-manifest.json");
  const manifestFromDisk =
    (await pathExists(manifestPath))
      ? await readJsonFile<JobManifest | null>(manifestPath, null)
      : null;
  const manifest = normalizeManifest(job, manifestFromDisk ?? job.manifest);

  const reportUrl = manifest?.qualityReportUrl ?? `/api/jobs/${job.id}/artifacts/model/quality-report.json`;
  const normalizedDiagnostics = diagnostics
    ? {
        ...diagnostics,
        reportUrl: diagnostics.reportUrl ?? reportUrl,
        renderability: manifest
          ? {
              ...diagnostics.renderability,
              faithfulNonEmpty: diagnostics.renderability.faithfulNonEmpty || Boolean(manifest.objUrl),
              selectedNonEmpty: diagnostics.renderability.selectedNonEmpty || Boolean(manifest.objUrl),
              reason: diagnostics.renderability.reason ?? "Migrado de job legado sem checagem automatica de renderizacao."
            }
          : diagnostics.renderability,
        candidateDecisionReason:
          diagnostics.candidateDecisionReason ?? (manifest ? "Migrado de job legado sem avaliacao de candidatos." : null)
      }
    : diagnostics;

  return {
    ...job,
    status: job.status === "rejected" ? job.status : job.status,
    diagnostics: normalizedDiagnostics,
    manifest: job.status === "rejected" ? null : manifest
  };
}
