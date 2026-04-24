import archiver from "archiver";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { evaluateArtifactCandidates } from "../src/artifact-candidate-evaluator.js";
import { prepareFaithfulMeshArtifact } from "../src/mesh-cleaner.js";
import { createWebTextureAsset } from "../src/texture-web-optimizer.js";
import type { JobDiagnostics, JobManifest, JobRecord, MeshAsset } from "../src/types.js";

function artifactUrl(jobId: string, filePath: string): string {
  return `/api/jobs/${jobId}/artifacts/model/${encodeURIComponent(basename(filePath))}`;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function copyRecoveryOutput(recoveryDir: string, modelDir: string): Promise<{
  objPath: string;
  mtlPath: string;
}> {
  await mkdir(modelDir, { recursive: true });
  const sourceObj = join(recoveryDir, "texturedMesh.obj");
  const sourceMtl = join(recoveryDir, "texturedMesh.mtl");
  const objPath = join(modelDir, "texturedMesh-recovered.obj");
  const mtlPath = join(modelDir, "texturedMesh-recovered.mtl");

  await copyFile(sourceObj, objPath);
  await copyFile(sourceMtl, mtlPath);
  const objRaw = await readFile(objPath, "utf8");
  await writeFile(
    objPath,
    objRaw.replace(/^mtllib\s+.+$/im, `mtllib ${basename(mtlPath)}`),
    "utf8"
  );

  for (const fileName of await readdir(recoveryDir)) {
    if (/^texture_\d+\.(png|jpe?g|webp|tiff?)$/i.test(fileName)) {
      await copyFile(join(recoveryDir, fileName), join(modelDir, fileName));
    }
  }

  return { objPath, mtlPath };
}

async function createZip(sourceDir: string, zipPath: string): Promise<void> {
  await mkdir(dirname(zipPath), { recursive: true });
  await rm(zipPath, { force: true });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const output = createWriteStream(zipPath);
    const archive = archiver("zip", { store: true, zlib: { level: 0 } });
    output.on("close", () => resolvePromise());
    archive.on("error", (error: Error) => rejectPromise(error));
    archive.pipe(output);
    archive.directory(sourceDir, false);
    void archive.finalize();
  });
}

function appendLog(job: JobRecord, message: string): string[] {
  const logs = job.logs ?? [];
  return [...logs.slice(-390), message];
}

function updateDiagnostics(
  diagnostics: JobDiagnostics | null,
  evaluation: Awaited<ReturnType<typeof evaluateArtifactCandidates>>,
  atlasStats: NonNullable<JobDiagnostics["atlasStats"]>,
  referenceConfidence: number,
  removedComponents: number,
  removedFaces: number
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    textureStats: evaluation.textureStats,
    atlasStats,
    interiorFaceCoverage: evaluation.textureStats.interiorFaceCoverage,
    exteriorNeutralizedFaces: evaluation.textureStats.exteriorNeutralizedFaces,
    seamScore: evaluation.textureStats.seamScore,
    holeStats: evaluation.holeStats,
    renderability: evaluation.renderability,
    baselineComparison: evaluation.baselineComparison,
    candidateDecisionReason: evaluation.decisionReason,
    geometry: {
      ...diagnostics.geometry,
      referenceFrameConfidence: referenceConfidence,
      removedComponents,
      removedFaces
    },
    fallbacks: {
      ...diagnostics.fallbacks,
      faithful: evaluation.selectedCandidate === "faithful-web" ? null : "faithful-web indisponivel; mantendo melhor mesh texturizada."
    }
  };
}

async function main(): Promise<void> {
  const [jobId, recoveryDirArg] = process.argv.slice(2);
  if (!jobId || !recoveryDirArg) {
    throw new Error("Uso: tsx apps/server/scripts/recover_textured_job.ts <jobId> <TexturingRecoveryDir>");
  }

  const rootDir = process.cwd();
  const jobDir = join(rootDir, "jobs", jobId);
  const jobPath = join(jobDir, "job.json");
  const artifactsDir = join(jobDir, "artifacts");
  const modelDir = join(artifactsDir, "model");
  const manifestPath = join(artifactsDir, "model-manifest.json");
  const oldManifest = await readJson<JobManifest>(manifestPath);
  const job = await readJson<JobRecord>(jobPath);

  await rm(join(modelDir, "web-textures"), { recursive: true, force: true });
  const recovered = await copyRecoveryOutput(recoveryDirArg, modelDir);
  const faithfulMesh = await prepareFaithfulMeshArtifact(recovered.objPath, modelDir, job.sceneType);
  const faithfulMtlPath = join(modelDir, `${basename(faithfulMesh.objPath, extname(faithfulMesh.objPath))}.mtl`);
  const webAsset = await createWebTextureAsset(modelDir, faithfulMesh.objPath, faithfulMtlPath);
  if (!webAsset) {
    throw new Error("A malha recuperada tem MTL, mas nao gerou textura web com map_Kd.");
  }

  const evaluation = await evaluateArtifactCandidates({
    sceneType: job.sceneType,
    modelDir,
    meshCandidates: [
      {
        id: "meshroom-baseline",
        label: "Meshroom recovered textured baseline",
        objPath: recovered.objPath,
        mtlPath: recovered.mtlPath
      },
      {
        id: "faithful-clean",
        label: "Malha fiel limpa recuperada",
        objPath: faithfulMesh.objPath,
        mtlPath: faithfulMtlPath
      },
      {
        id: "faithful-web",
        label: "Reconstrucao fiel web recuperada",
        objPath: webAsset.objPath,
        mtlPath: webAsset.mtlPath
      }
    ],
    splatCandidate: null,
    atlasStats: webAsset.atlasStats,
    removedComponents: faithfulMesh.removedComponents,
    removedFaces: faithfulMesh.removedFaces
  });

  const selectedMtl = evaluation.selectedMesh.mtlPath;
  const faithfulAsset: MeshAsset = {
    type: "mesh",
    objUrl: artifactUrl(jobId, evaluation.selectedMesh.objPath),
    mtlUrl: selectedMtl ? artifactUrl(jobId, selectedMtl) : null,
    glbUrl: null,
    fileName: basename(evaluation.selectedMesh.objPath)
  };
  const realAsset: MeshAsset = {
    type: "mesh",
    objUrl: artifactUrl(jobId, recovered.objPath),
    mtlUrl: artifactUrl(jobId, recovered.mtlPath),
    glbUrl: null,
    fileName: basename(recovered.objPath)
  };
  const referenceFrame = faithfulMesh.referenceFrame ?? oldManifest.referenceFrame;
  const manifest: JobManifest = {
    ...oldManifest,
    type: "obj",
    faithfulAsset,
    realAsset,
    artifactCandidates: evaluation.candidates,
    selectedCandidate: evaluation.selectedCandidate,
    qualityReportUrl: oldManifest.qualityReportUrl ?? artifactUrl(jobId, join(modelDir, "quality-report.json")),
    textureReportUrl: artifactUrl(jobId, evaluation.textureReportPath),
    visualReportUrl: artifactUrl(jobId, evaluation.visualReportPath),
    viewerCompatibility: evaluation.viewerCompatibility,
    referenceFrame,
    objUrl: faithfulAsset.objUrl,
    mtlUrl: faithfulAsset.mtlUrl,
    glbUrl: null,
    downloadUrl: `/api/jobs/${jobId}/download/original`,
    generatedAt: new Date().toISOString(),
    fileName: faithfulAsset.fileName
  };

  const diagnostics = updateDiagnostics(
    job.diagnostics,
    evaluation,
    webAsset.atlasStats,
    referenceFrame?.confidence ?? 0,
    faithfulMesh.removedComponents,
    faithfulMesh.removedFaces
  );
  if (diagnostics) {
    await writeJson(join(modelDir, "quality-report.json"), diagnostics);
  }

  const zipPath = join(artifactsDir, "original.zip");
  await createZip(modelDir, zipPath);

  const updatedJob: JobRecord = {
    ...job,
    status: "completed",
    currentStage: "Concluido",
    progress: {
      percent: 100,
      completedSteps: job.progress.totalSteps,
      totalSteps: job.progress.totalSteps,
      activeStep: job.progress.totalSteps
    },
    updatedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    error: null,
    logs: appendLog(
      {
        ...job,
        logs: appendLog(job, "Textura recuperada em 8192 a partir do cache TexturingRecovery8192.")
      },
      "Artefato fiel texturizado republicado sem refazer COLMAP/Meshroom completo."
    ),
    diagnostics,
    manifest,
    zipPath
  };

  await writeJson(manifestPath, manifest);
  await writeJson(jobPath, updatedJob);
  console.log(JSON.stringify({
    jobId,
    selectedCandidate: evaluation.selectedCandidate,
    textureCount: evaluation.textureStats.textureCount,
    interiorFaceCoverage: evaluation.textureStats.interiorFaceCoverage,
    faithfulObj: faithfulAsset.objUrl,
    faithfulMtl: faithfulAsset.mtlUrl,
    zipPath
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
