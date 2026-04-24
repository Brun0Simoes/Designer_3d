import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import archiver from "archiver";
import obj2gltf from "obj2gltf";
import {
  evaluateColmapAcceptance,
  evaluatePhotoAcceptance
} from "./acceptance-gate.js";
import { evaluateArtifactCandidates } from "./artifact-candidate-evaluator.js";
import { runColmapCapture, resolveColmapBackend, type ColmapCaptureMetrics } from "./colmap.js";
import { jobsDir, maxRetainedCaptureSessions, maxRetainedJobs, scratchJobsDir, workspaceRoot } from "./config.js";
import {
  cloneFile,
  copyDirectoryRecursive,
  ensureDir,
  getFileSize,
  listDirectories,
  listFilesRecursive,
  pathExists,
  readJsonFile,
  removeDirectory,
  writeJsonFile
} from "./fs-utils.js";
import { resolveGaussianSplatExecutable, tryGenerateGaussianSplat } from "./gaussian-splat.js";
import { migrateLoadedJobRecord } from "./job-record-migration.js";
import { buildMeshroomArgs, isSupportedImageFile, resolveMeshroomExecutable } from "./meshroom.js";
import { findMeshroomCameraPoseSet } from "./meshroom-camera-poses.js";
import { prepareFaithfulMeshArtifact } from "./mesh-cleaner.js";
import { classifyMeshroomFailure } from "./job-diagnostics.js";
import {
  analyzeInputPhotos,
  normalizeJobDiagnostics,
  withArtifactDiagnostics,
  withColmapDiagnostics,
  withFailureDiagnostics,
  withFallbackDiagnostics,
  withGeometryDiagnostics,
  withHardwareDowngradeDiagnostics,
  withPipelineAttempt,
  withPublicationDiagnostics,
  withResourceBudgetDiagnostics
} from "./photo-analysis.js";
import { decideInteriorColmapPublishMode, decideReferenceFramePublishMode } from "./pipeline-policy.js";
import { buildMaxNightResourceBudget, createHardwareDowngrade, ensureBudgetHasDiskHeadroom } from "./resource-budget.js";
import { SettingsStore } from "./settings-store.js";
import { buildStructuredSceneFromObj } from "./structured-scene.js";
import { exportStructuredSceneToObj } from "./structured-scene-export.js";
import { buildSurfaceCloudFromObj } from "./surface-cloud.js";
import { enhanceTextureSharpness } from "./texture-sharpness.js";
import { createWebTextureAsset } from "./texture-web-optimizer.js";
import type {
  FaithfulAsset,
  JobDiagnostics,
  JobEvent,
  JobManifest,
  JobProgress,
  JobRecord,
  PipelineProfile,
  SceneType,
  UploadImage
} from "./types.js";

const JOB_FILE = "job.json";
const LOG_LIMIT = 400;
const execFileAsync = promisify(execFile);
const PIPELINE_ATTEMPTS: PipelineProfile[] = ["quality", "safe"];

const PIPELINE_STAGES = [
  { node: "CameraInit", label: "Preparando cameras" },
  { node: "FeatureExtraction", label: "Extraindo features" },
  { node: "ImageMatching", label: "Agrupando imagens" },
  { node: "FeatureMatching", label: "Relacionando imagens" },
  { node: "StructureFromMotion", label: "Estimando cameras" },
  { node: "PrepareDenseScene", label: "Preparando cena densa" },
  { node: "DepthMap", label: "Calculando mapas de profundidade" },
  { node: "DepthMapFilter", label: "Filtrando mapas de profundidade" },
  { node: "Meshing", label: "Gerando malha" },
  { node: "MeshFiltering", label: "Filtrando malha" },
  { node: "Texturing", label: "Aplicando textura" },
  { node: "Publish", label: "Publicando modelo" }
] as const;

const TOTAL_PIPELINE_STEPS = PIPELINE_STAGES.length;
const PROCESS_STAGE_INDEX = new Map<string, number>([
  ["alicevision_camerainit", 0],
  ["alicevision_featureextraction", 1],
  ["alicevision_imagematching", 2],
  ["alicevision_featurematching", 3],
  ["alicevision_incrementalsfm", 4],
  ["alicevision_globalsfm", 4],
  ["alicevision_preparedensescene", 5],
  ["alicevision_depthmapestimation", 6],
  ["alicevision_depthmapfiltering", 7],
  ["alicevision_meshing", 8],
  ["alicevision_meshfiltering", 9],
  ["alicevision_texturing", 10]
]);

type PipelineNodeState = "missing" | "evidence" | "submitted" | "running" | "success" | "error";

interface PreparedArtifacts {
  manifest: JobManifest | null;
  rejection: {
    category: string;
    reason: string;
  } | null;
}

function createProgress(percent: number, completedSteps: number, activeStep: number): JobProgress {
  return {
    percent,
    completedSteps,
    totalSteps: TOTAL_PIPELINE_STEPS,
    activeStep
  };
}

function defaultProgress(status: JobRecord["status"], previous?: JobProgress): JobProgress {
  switch (status) {
    case "queued":
      return createProgress(0, 0, 0);
    case "validating":
      return createProgress(3, 0, 1);
    case "running":
      return previous ?? createProgress(6, 0, 1);
    case "exporting":
      return createProgress(97, TOTAL_PIPELINE_STEPS, TOTAL_PIPELINE_STEPS);
    case "completed":
      return createProgress(100, TOTAL_PIPELINE_STEPS, TOTAL_PIPELINE_STEPS);
    case "rejected":
    case "failed":
    case "cancelled":
      return previous
        ? {
            ...previous,
            percent: Math.max(
              previous.percent,
              previous.completedSteps ? Math.round((previous.completedSteps / TOTAL_PIPELINE_STEPS) * 100) : 0
            ),
            activeStep: previous.activeStep || Math.min(previous.completedSteps + 1, TOTAL_PIPELINE_STEPS)
          }
        : createProgress(0, 0, 0);
    default:
      return previous ?? createProgress(0, 0, 0);
  }
}

function sameProgress(left: JobProgress, right: JobProgress): boolean {
  return (
    left.percent === right.percent &&
    left.completedSteps === right.completedSteps &&
    left.totalSteps === right.totalSteps &&
    left.activeStep === right.activeStep
  );
}

function normalizeProcessName(value: string): string {
  return value.trim().toLowerCase().replace(/\.exe$/, "");
}

async function resolveActiveProcessStage(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("tasklist", ["/fo", "csv", "/nh"], { windowsHide: true });
    const lines = stdout
      .toString()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    for (const line of lines) {
      const processName = line.replace(/^"([^"]+)".*$/, "$1");
      const stageIndex = PROCESS_STAGE_INDEX.get(normalizeProcessName(processName));
      if (stageIndex !== undefined) {
        return stageIndex;
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function readPipelineNodeState(nodeDir: string): Promise<PipelineNodeState> {
  if (!(await pathExists(nodeDir))) {
    return "missing";
  }

  const entries = await readdir(nodeDir, { withFileTypes: true });
  if (!entries.length) {
    return "missing";
  }

  let hasEvidence = false;
  let hasSubmitted = false;
  let hasRunning = false;
  let hasSuccess = false;
  let hasError = false;

  for (const entry of entries) {
    const entryPath = join(nodeDir, entry.name);

    if (entry.isFile()) {
      hasEvidence = true;
      continue;
    }

    if (!entry.isDirectory()) {
      continue;
    }

    const statusPath = join(entryPath, "status");
    if (await pathExists(statusPath)) {
      hasEvidence = true;
      try {
        const rawStatus = await readFile(statusPath, "utf8");
        const parsed = JSON.parse(rawStatus) as { status?: string };
        const status = String(parsed.status ?? "").toUpperCase();

        if (status === "SUCCESS") {
          hasSuccess = true;
        } else if (status === "RUNNING") {
          hasRunning = true;
        } else if (status === "SUBMITTED") {
          hasSubmitted = true;
        } else if (status) {
          hasError = true;
        }
      } catch {
        hasEvidence = true;
      }
      continue;
    }

    const nestedEntries = await readdir(entryPath, { withFileTypes: true });
    if (nestedEntries.length) {
      hasEvidence = true;
    }
  }

  if (hasError) return "error";
  if (hasRunning) return "running";
  if (hasSubmitted) return "submitted";
  if (hasSuccess) return "success";
  if (hasEvidence) return "evidence";
  return "missing";
}

async function inspectPipelineProgress(workspaceDir: string): Promise<{ currentStage: string; progress: JobProgress }> {
  const cacheDir = join(workspaceDir, "MeshroomCache");
  const states = await Promise.all(PIPELINE_STAGES.map((stage) => readPipelineNodeState(join(cacheDir, stage.node))));
  const activeProcessStage = await resolveActiveProcessStage();

  if (activeProcessStage !== null) {
    for (let index = 0; index < activeProcessStage; index += 1) {
      if (states[index] === "evidence") {
        states[index] = "success";
      }
    }
  }

  let completedSteps = 0;
  for (const state of states) {
    if (state === "success") {
      completedSteps += 1;
      continue;
    }
    break;
  }

  let activeIndex = activeProcessStage;
  if (activeIndex === null) {
    activeIndex = states.findIndex((state, index) => {
      return index >= completedSteps && (state === "running" || state === "submitted" || state === "evidence" || state === "error");
    });

    if (activeIndex < 0) {
      activeIndex = completedSteps < TOTAL_PIPELINE_STEPS ? completedSteps : TOTAL_PIPELINE_STEPS - 1;
    }
  }

  const safeActiveIndex = Math.min(Math.max(activeIndex, 0), TOTAL_PIPELINE_STEPS - 1);
  const currentStage = PIPELINE_STAGES[safeActiveIndex]?.label ?? "Processando";

  let percent = Math.round((completedSteps / TOTAL_PIPELINE_STEPS) * 100);
  if (completedSteps < TOTAL_PIPELINE_STEPS) {
    percent = Math.max(percent, Math.round(((completedSteps + 0.45) / TOTAL_PIPELINE_STEPS) * 100));
  }

  return {
    currentStage,
    progress: createProgress(Math.min(percent, 96), completedSteps, safeActiveIndex + 1)
  };
}

export function generateJobId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const random = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${random}`;
}

function createJobRecord(jobId: string, name: string, sceneType: SceneType, uploadImages: UploadImage[]): JobRecord {
  const baseDir = join(jobsDir, jobId);
  const scratchBaseDir = join(scratchJobsDir, jobId);
  return {
    id: jobId,
    name: name.trim() || `Reconstrucao ${new Date().toLocaleString("pt-BR")}`,
    sceneType,
    status: "queued",
    currentStage: "Aguardando fila",
    progress: createProgress(0, 0, 0),
    imageCount: uploadImages.length,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    error: null,
    logs: ["Job criado e aguardando execucao."],
    inputDir: join(baseDir, "inputs"),
    workspaceDir: join(scratchBaseDir, "workspace"),
    artifactsDir: join(baseDir, "artifacts"),
    uploadImages,
    diagnostics: null,
    manifest: null,
    zipPath: null
  };
}

function detectStage(logLine: string): string | null {
  const line = logLine.toLowerCase();
  if (line.includes("featureextraction")) return "Extraindo features";
  if (line.includes("image matching")) return "Agrupando imagens";
  if (line.includes("featurematching")) return "Relacionando imagens";
  if (line.includes("structurefrommotion") || line.includes("incremental sfm")) return "Estimando cameras";
  if (line.includes("preparedensescene")) return "Preparando cena densa";
  if (line.includes("depthmapfilter")) return "Filtrando mapas de profundidade";
  if (line.includes("depthmap")) return "Calculando mapas de profundidade";
  if (line.includes("meshing")) return "Gerando malha";
  if (line.includes("meshfiltering")) return "Filtrando malha";
  if (line.includes("texturing")) return "Aplicando textura";
  return null;
}

function toEvent(job: JobRecord): JobEvent {
  return {
    type: "job",
    job
  };
}

function summarizeDiagnostics(diagnostics: JobDiagnostics): string[] {
  const lines = [
    `Analise das fotos: score ${diagnostics.qualityScore}/100, ${diagnostics.summary.totalImages} imagens, media ${diagnostics.summary.averageMegapixels} MP.`
  ];
  lines.push(
    `Cobertura ${diagnostics.summary.coverageScore}/100, overlap ${diagnostics.summary.overlapScore}/100, sequencia ${diagnostics.summary.sequenceScore}/100.`
  );
  lines.push(
    `Pre-processamento: ${diagnostics.summary.keptImages} mantidas, ${diagnostics.summary.auxiliaryImages} auxiliares, ${diagnostics.summary.discardedImages} descartadas.`
  );
  lines.push(
    `Padrao teste3: neutro ${diagnostics.summary.neutralFrameScore}/100, alto ${diagnostics.summary.upwardFrameScore}/100, baixo ${diagnostics.summary.downwardFrameScore}/100, ancoras ${diagnostics.summary.anchorContinuityScore}/100.`
  );

  if (diagnostics.summary.blurryImages > 0) {
    lines.push(`Nitidez baixa em ${diagnostics.summary.blurryImages} fotos.`);
  }
  if (diagnostics.summary.darkImages > 0) {
    lines.push(`Iluminacao insuficiente em ${diagnostics.summary.darkImages} fotos.`);
  }
  if (diagnostics.summary.duplicateImages > 0) {
    lines.push(`Fotos quase duplicadas detectadas: ${diagnostics.summary.duplicateImages}.`);
  }
  if (diagnostics.summary.lowResolutionImages > 0) {
    lines.push(`Fotos de baixa resolucao detectadas: ${diagnostics.summary.lowResolutionImages}.`);
  }

  for (const issue of diagnostics.issues.slice(0, 4)) {
    lines.push(`[${issue.severity}] ${issue.message}`);
  }

  return lines;
}

function getProcessingInputDir(job: JobRecord): string {
  return join(dirname(job.workspaceDir), "processing-inputs");
}

function getDenseInputDir(job: JobRecord): string {
  return join(dirname(job.workspaceDir), "dense-inputs");
}

function getColmapWorkspace(job: JobRecord): string {
  return join(dirname(job.workspaceDir), "colmap");
}

async function hasRecoverableMeshroomOutput(job: JobRecord): Promise<boolean> {
  return (
    (await pathExists(join(job.workspaceDir, "texturedMesh.obj"))) &&
    (await pathExists(join(job.workspaceDir, "texturedMesh.mtl")))
  );
}

function tokenizeMtlLine(line: string): string[] {
  return line.match(/"[^"]+"|\S+/g)?.map((token) => token.replace(/^"|"$/g, "")) ?? [];
}

async function resolveObjMtlPath(objPath: string): Promise<string | null> {
  const sidecarMtl = join(dirname(objPath), `${basename(objPath, extname(objPath))}.mtl`);
  if (await pathExists(sidecarMtl)) {
    return sidecarMtl;
  }

  try {
    const raw = await readFile(objPath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.toLowerCase().startsWith("mtllib ")) {
        continue;
      }

      const materialFile = resolve(dirname(objPath), line.slice(7).trim());
      if (await pathExists(materialFile)) {
        return materialFile;
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function hasDiffuseTextureMap(mtlPath: string | null): Promise<boolean> {
  if (!mtlPath || !(await pathExists(mtlPath))) {
    return false;
  }

  const raw = await readFile(mtlPath, "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const tokens = tokenizeMtlLine(rawLine.trim());
    if (tokens[0]?.toLowerCase() !== "map_kd" || tokens.length < 2) {
      continue;
    }

    const texturePath = resolve(dirname(mtlPath), tokens[tokens.length - 1]!);
    if (await pathExists(texturePath)) {
      return true;
    }
  }

  return false;
}

function toArtifactUrl(jobId: string, artifactRoot: string, targetPath: string): string {
  const relative = targetPath
    .replace(`${artifactRoot}\\`, "")
    .replace(`${artifactRoot}/`, "")
    .replace(/\\/g, "/");
  return `/api/jobs/${jobId}/artifacts/${relative}`;
}

async function writeQualityReportArtifact(job: JobRecord): Promise<string> {
  const modelDir = join(job.artifactsDir, "model");
  await ensureDir(modelDir);
  const reportPath = join(modelDir, "quality-report.json");
  const reportUrl = `/api/jobs/${job.id}/artifacts/model/quality-report.json`;
  await writeJsonFile(reportPath, {
    jobId: job.id,
    status: job.status,
    sceneType: job.sceneType,
    diagnostics: job.diagnostics,
    generatedAt: new Date().toISOString()
  });
  return reportUrl;
}

async function terminateProcessTree(pid: number): Promise<void> {
  try {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } catch {
    // best effort
  }
}

async function cleanupLingeringMeshroomProcesses(): Promise<void> {
  const command = `
    Get-CimInstance Win32_Process |
      Where-Object {
        $_.CommandLine -and
        $_.CommandLine -like '*${workspaceRoot.replace(/\\/g, "\\\\")}*' -and
        (
          $_.Name -like 'meshroom_batch*' -or
          $_.Name -like 'aliceVision_*'
        )
      } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  `;

  try {
    await execFileAsync("powershell", ["-NoProfile", "-Command", command], {
      windowsHide: true,
      timeout: 10000
    });
  } catch {
    // best effort
  }
}

export class JobManager {
  private readonly settingsStore: SettingsStore;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly queue: string[] = [];
  private readonly events = new EventEmitter();
  private activeProcess: {
    jobId: string;
    child: ChildProcessByStdio<null, Readable, Readable>;
  } | null = null;
  private activeAbortController: {
    jobId: string;
    controller: AbortController;
  } | null = null;
  private stageTimer: NodeJS.Timeout | null = null;

  constructor(settingsStore: SettingsStore) {
    this.settingsStore = settingsStore;
  }

  async initialize(): Promise<void> {
    await ensureDir(jobsDir);
    await cleanupLingeringMeshroomProcesses();
    const artifactRecoveryJobIds: string[] = [];
    const directories = await listDirectories(jobsDir);
    for (const directory of directories) {
      const jobPath = join(directory, JOB_FILE);
      const job = await readJsonFile<JobRecord | null>(jobPath, null);
      if (!job) {
        continue;
      }

      const normalized = await migrateLoadedJobRecord({
        ...job,
        diagnostics: normalizeJobDiagnostics(job.diagnostics, job.sceneType, job.imageCount),
        progress: job.progress ?? defaultProgress(job.status)
      });
      if (["queued", "validating", "running", "exporting"].includes(normalized.status)) {
        if (await hasRecoverableMeshroomOutput(normalized)) {
          normalized.status = "exporting";
          normalized.currentStage = "Organizando artefatos";
          normalized.error = null;
          normalized.updatedAt = new Date().toISOString();
          normalized.logs = [
            ...normalized.logs,
            "Processamento recuperado apos reinicializacao; Meshroom ja publicou a malha texturizada."
          ].slice(-LOG_LIMIT);
          normalized.progress = createProgress(97, TOTAL_PIPELINE_STEPS, TOTAL_PIPELINE_STEPS);
          artifactRecoveryJobIds.push(normalized.id);
          await this.persist(normalized);
          this.jobs.set(normalized.id, normalized);
          continue;
        }

        normalized.status = "failed";
        normalized.currentStage = "Interrompido";
        normalized.error = "O aplicativo foi reiniciado durante o processamento.";
        normalized.finishedAt = new Date().toISOString();
        normalized.updatedAt = new Date().toISOString();
        normalized.logs = [...normalized.logs, "Processamento interrompido por reinicializacao do aplicativo."].slice(-LOG_LIMIT);
        normalized.progress = defaultProgress(normalized.status, normalized.progress);
        await this.persist(normalized);
      }

      this.jobs.set(normalized.id, normalized);
    }

    await this.cleanupRetention();
    for (const jobId of artifactRecoveryJobIds) {
      void this.completeRecoveredArtifacts(jobId);
    }
  }

  listJobs(): JobRecord[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getJob(jobId: string): JobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  subscribe(jobId: string, listener: (event: JobEvent) => void): () => void {
    const channel = `job:${jobId}`;
    this.events.on(channel, listener);
    const current = this.jobs.get(jobId);
    if (current) {
      listener(toEvent(current));
    }
    return () => {
      this.events.off(channel, listener);
    };
  }

  async createJob(jobId: string, name: string, sceneType: SceneType, uploadImages: UploadImage[]): Promise<JobRecord> {
    const job = createJobRecord(jobId, name, sceneType, uploadImages);
    await ensureDir(job.inputDir);
    await ensureDir(job.workspaceDir);
    await ensureDir(job.artifactsDir);
    this.jobs.set(jobId, job);
    this.queue.push(jobId);
    await this.persist(job);
    this.emit(job);
    void this.processNext();
    return job;
  }

  async cancelJob(jobId: string): Promise<JobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return null;
    }

    if (this.activeProcess?.jobId === jobId) {
      await terminateProcessTree(this.activeProcess.child.pid ?? 0);
      this.stopStageMonitor();
      await this.update(jobId, {
        status: "cancelled",
        currentStage: "Cancelado pelo usuario",
        finishedAt: new Date().toISOString(),
        error: "Job cancelado pelo usuario."
      }, "Processo interrompido pelo usuario.");
      return this.jobs.get(jobId) ?? null;
    }

    if (this.activeAbortController?.jobId === jobId) {
      this.activeAbortController.controller.abort();
      await this.update(jobId, {
        status: "cancelled",
        currentStage: "Cancelado pelo usuario",
        finishedAt: new Date().toISOString(),
        error: "Job cancelado pelo usuario."
      }, "Processo de validacao interrompido pelo usuario.");
      return this.jobs.get(jobId) ?? null;
    }

    const pendingIndex = this.queue.indexOf(jobId);
    if (pendingIndex >= 0) {
      this.queue.splice(pendingIndex, 1);
      await this.update(jobId, {
        status: "cancelled",
        currentStage: "Cancelado antes da execucao",
        finishedAt: new Date().toISOString(),
        error: "Job cancelado antes de iniciar."
      }, "Job removido da fila.");
    }

    return this.jobs.get(jobId) ?? null;
  }

  private async publishDiagnosticsReport(jobId: string): Promise<string | null> {
    const job = this.jobs.get(jobId);
    if (!job || !job.diagnostics) {
      return null;
    }

    const reportUrl = await writeQualityReportArtifact(job);
    const diagnosticsWithReport = {
      ...job.diagnostics,
      reportUrl
    };
    await this.update(jobId, {
      diagnostics: diagnosticsWithReport
    });
    return reportUrl;
  }

  private async prepareProcessingInputs(jobId: string): Promise<string> {
    const job = this.jobs.get(jobId);
    if (!job?.diagnostics) {
      throw new Error("Diagnostico indisponivel para preparar a entrada filtrada.");
    }

    const processingDir = getProcessingInputDir(job);
    await removeDirectory(processingDir);
    await ensureDir(processingDir);

    const structuralFrames = job.diagnostics.frames.filter((frame) => frame.decision === "kept");
    const selectedFrames =
      structuralFrames.length >= 8
        ? structuralFrames
        : job.diagnostics.frames.filter((frame) => frame.decision !== "discarded");
    if (selectedFrames.length < 8) {
      throw new Error("A filtragem automatica reduziu demais o conjunto; envie mais quadros neutros para continuar.");
    }

    for (const frame of selectedFrames) {
      await cloneFile(join(job.inputDir, frame.fileName), join(processingDir, frame.fileName));
    }

    await this.update(
      jobId,
      {},
      structuralFrames.length >= 8
        ? `Entrada geometrica preparada: ${selectedFrames.length} quadros estruturais para o COLMAP (${job.diagnostics.summary.keptImages} mantidos, ${job.diagnostics.summary.auxiliaryImages} auxiliares reservados para suporte visual).`
        : `Entrada filtrada preparada: ${selectedFrames.length} quadros para processamento (${job.diagnostics.summary.keptImages} mantidos + ${job.diagnostics.summary.auxiliaryImages} auxiliares).`
    );

    return processingDir;
  }

  private async prepareDenseInputsFromColmap(jobId: string, sourceDir: string, metrics: ColmapCaptureMetrics): Promise<string> {
    const job = this.jobs.get(jobId);
    if (!job?.diagnostics || metrics.registeredImageNames.length < 8) {
      return sourceDir;
    }

    const denseDir = getDenseInputDir(job);
    await removeDirectory(denseDir);
    await ensureDir(denseDir);

    const copied: string[] = [];
    for (const rawName of metrics.registeredImageNames) {
      const fileName = basename(rawName);
      const sourcePath = join(sourceDir, fileName);
      if (!(await pathExists(sourcePath))) {
        continue;
      }

      await cloneFile(sourcePath, join(denseDir, fileName));
      copied.push(fileName);
    }

    if (copied.length < 8) {
      await removeDirectory(denseDir);
      await this.update(
        jobId,
        {},
        "COLMAP registrou poucos quadros copiaveis; Meshroom usara a entrada filtrada completa."
      );
      return sourceDir;
    }

    await this.update(
      jobId,
      {
        diagnostics: withPublicationDiagnostics(this.jobs.get(jobId)?.diagnostics ?? job.diagnostics, {
          framesUsedInDense: copied
        })
      },
      `Entrada densa preparada com ${copied.length} quadros registrados pelo COLMAP.`
    );
    return denseDir;
  }

  private async rejectJob(jobId: string, category: string, reason: string, logLine: string): Promise<void> {
    const current = this.jobs.get(jobId);
    if (!current) {
      return;
    }

    const diagnostics = withFailureDiagnostics(current.diagnostics, category, reason);
    await this.update(jobId, {
      status: "rejected",
      currentStage: "Rejeitado",
      finishedAt: new Date().toISOString(),
      error: reason,
      manifest: null,
      diagnostics
    }, logLine);
    await this.publishDiagnosticsReport(jobId);
  }

  private async processNext(): Promise<void> {
    if (this.activeProcess || this.queue.length === 0) {
      return;
    }

    const nextJobId = this.queue.shift();
    if (!nextJobId) {
      return;
    }

    const job = this.jobs.get(nextJobId);
    if (!job) {
      void this.processNext();
      return;
    }

    const settings = await this.settingsStore.read();
    const executable = await resolveMeshroomExecutable(settings.meshroomExecutable);
    if (!executable) {
      await this.update(nextJobId, {
        status: "failed",
        currentStage: "Configuracao pendente",
        finishedAt: new Date().toISOString(),
        error: "Meshroom nao encontrado automaticamente na raiz do projeto ou nos caminhos padrao."
      }, "Execucao abortada porque o Meshroom nao foi encontrado automaticamente.");
      void this.processNext();
      return;
    }

    await this.update(nextJobId, {
      status: "validating",
      currentStage: "Validando fotos",
      startedAt: new Date().toISOString(),
      error: null
    }, `Executavel selecionado: ${executable}`);

    const inputFiles = (await readdir(job.inputDir)).filter(isSupportedImageFile);
    if (inputFiles.length < 8) {
      await this.update(nextJobId, {
        status: "failed",
        currentStage: "Falha de validacao",
        finishedAt: new Date().toISOString(),
        error: "Envie ao menos 8 fotos para iniciar a reconstrucao."
      }, "Validacao falhou: menos de 8 imagens disponiveis.");
      void this.processNext();
      return;
    }

    try {
      const diagnostics = await analyzeInputPhotos(job.inputDir, job.uploadImages, job.sceneType);
      await this.update(
        nextJobId,
        {
          diagnostics
        },
        summarizeDiagnostics(diagnostics)[0]
      );

      for (const line of summarizeDiagnostics(diagnostics).slice(1)) {
        await this.update(nextJobId, {}, line);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha ao analisar as fotos enviadas.";
      await this.update(nextJobId, {
        status: "failed",
        currentStage: "Falha de validacao",
        finishedAt: new Date().toISOString(),
        error: message
      }, message);
      void this.processNext();
      return;
    }

    const photoGateJob = this.jobs.get(nextJobId);
    if (!photoGateJob?.diagnostics) {
      await this.update(nextJobId, {
        status: "failed",
        currentStage: "Falha de validacao",
        finishedAt: new Date().toISOString(),
        error: "A analise das fotos nao gerou um diagnostico utilizavel."
      }, "Falha interna: diagnostico das fotos indisponivel.");
      void this.processNext();
      return;
    }

    if (photoGateJob.sceneType === "interior") {
      try {
        const budget = await buildMaxNightResourceBudget();
        ensureBudgetHasDiskHeadroom(budget);
        await this.update(
          nextJobId,
          {
            diagnostics: withResourceBudgetDiagnostics(photoGateJob.diagnostics, budget)
          },
          `Orcamento maximo-noturno: CPU ${budget.cpuThreads}/${budget.logicalThreads} threads, RAM ate ${budget.ramCapGb} GB, VRAM ate ${budget.vramCapGb ?? "-"} GB.`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "Falha ao calcular o orcamento seguro de hardware.";
        await this.rejectJob(nextJobId, "resource-budget", message, message);
        void this.processNext();
        return;
      }
    }

    const photoGateDiagnostics = this.jobs.get(nextJobId)?.diagnostics ?? photoGateJob.diagnostics;
    const photoGate = evaluatePhotoAcceptance(photoGateDiagnostics);
    if (!photoGate.accepted && photoGate.category && photoGate.reason) {
      await this.rejectJob(nextJobId, photoGate.category, photoGate.reason, photoGate.reason);
      void this.processNext();
      return;
    }

    let processingInputDir = job.inputDir;
    try {
      processingInputDir = await this.prepareProcessingInputs(nextJobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha ao preparar a entrada filtrada para processamento.";
      await this.update(nextJobId, {
        status: "failed",
        currentStage: "Falha de pre-processamento",
        finishedAt: new Date().toISOString(),
        error: message
      }, message);
      void this.processNext();
      return;
    }

    await this.update(nextJobId, {
      currentStage: "Validando geometria",
      progress: createProgress(8, 0, 1)
    }, "As fotos passaram na pre-checagem; iniciando validacao geometrica.");

    const colmapBackend = await resolveColmapBackend();
    if (!colmapBackend) {
      await this.update(nextJobId, {
        diagnostics: withColmapDiagnostics(this.jobs.get(nextJobId)?.diagnostics ?? photoGateDiagnostics, {
          backend: null,
          available: false,
          reason: "O backend geometrico baseado em COLMAP/pycolmap nao esta disponivel nesta maquina."
        })
      });
      await this.rejectJob(
        nextJobId,
        "dependency",
        "O backend geometrico baseado em COLMAP/pycolmap nao esta disponivel nesta maquina.",
        "Validacao geometrica indisponivel: pycolmap nao foi encontrado."
      );
      void this.processNext();
      return;
    }

    try {
      const colmapMetrics = await this.runColmapStage(nextJobId, colmapBackend, processingInputDir);
      const afterColmap = this.jobs.get(nextJobId);
      if (!afterColmap?.diagnostics) {
        await this.rejectJob(
          nextJobId,
          "geometry-gate",
          "A validacao geometrica falhou antes de atualizar o diagnostico do job.",
          "Falha interna apos a etapa geometrica."
        );
        void this.processNext();
        return;
      }

      if (afterColmap.sceneType === "interior") {
        const decision = decideInteriorColmapPublishMode(afterColmap.diagnostics);
        await this.update(nextJobId, {
          diagnostics: withPublicationDiagnostics(afterColmap.diagnostics, {
            publishMode: decision.publishMode,
            confidenceLabel: decision.confidenceLabel,
            mergeConfidence: colmapMetrics.mergeConfidence
          })
        });

        if (!decision.accepted && decision.category && decision.reason) {
          await this.rejectJob(nextJobId, decision.category, decision.reason, decision.reason);
          void this.processNext();
          return;
        }

        if (decision.publishMode === "best-effort" && decision.reason) {
          await this.update(nextJobId, {}, decision.reason);
        }
      } else {
        const colmapGate = evaluateColmapAcceptance(afterColmap.sceneType, afterColmap.diagnostics);
        if (!colmapGate.accepted && colmapGate.category && colmapGate.reason) {
          await this.rejectJob(nextJobId, colmapGate.category, colmapGate.reason, colmapGate.reason);
          void this.processNext();
          return;
        }

        await this.update(nextJobId, {
          diagnostics: withPublicationDiagnostics(afterColmap.diagnostics, {
            publishMode: "final",
            confidenceLabel: "alta",
            mergeConfidence: colmapMetrics.mergeConfidence || 1
          })
        });
      }

      processingInputDir = await this.prepareDenseInputsFromColmap(nextJobId, processingInputDir, colmapMetrics);

      await this.update(
        nextJobId,
        {
          progress: createProgress(10, 0, 1)
        },
        `Geometria validada: ${colmapMetrics.registeredImages}/${colmapMetrics.inputImages} imagens registradas, erro medio ${colmapMetrics.meanReprojectionError?.toFixed(2) ?? "-"} px.`
      );
    } catch (error) {
      if (this.jobs.get(nextJobId)?.status === "cancelled") {
        void this.processNext();
        return;
      }
      const message = error instanceof Error ? error.message : "Falha ao validar a geometria via pycolmap.";
      await this.update(nextJobId, {
        diagnostics: withColmapDiagnostics(this.jobs.get(nextJobId)?.diagnostics ?? photoGateDiagnostics, {
          backend: "pycolmap",
          available: false,
          reason: message
        })
      });
      await this.rejectJob(nextJobId, "geometry-gate", message, message);
      void this.processNext();
      return;
    }

    await this.runMeshroom(job, executable, processingInputDir);
  }

  private async runColmapStage(
    jobId: string,
    backend: { python: string; script: string; backend: "pycolmap" },
    processingInputDir: string
  ): Promise<ColmapCaptureMetrics> {
    const current = this.jobs.get(jobId);
    if (!current) {
      throw new Error("Job nao encontrado para a etapa geometrica.");
    }

    const colmapWorkspace = getColmapWorkspace(current);
    await removeDirectory(colmapWorkspace);
    await ensureDir(colmapWorkspace);
    await this.update(jobId, {}, `Executando validacao geometrica com ${backend.backend}.`);

    const resourceBudget = current.sceneType === "interior" ? current.diagnostics?.resourceBudget ?? null : null;
    const controller = new AbortController();
    this.activeAbortController = { jobId, controller };
    let metrics: ColmapCaptureMetrics;
    try {
      metrics = await runColmapCapture(backend, processingInputDir, colmapWorkspace, current.sceneType, {
        resourceBudget,
        signal: controller.signal
      });
    } finally {
      if (this.activeAbortController?.jobId === jobId) {
        this.activeAbortController = null;
      }
    }
    const updated = this.jobs.get(jobId);
    let diagnostics = withColmapDiagnostics(updated?.diagnostics ?? current.diagnostics, {
        backend: metrics.backend,
        available: true,
        inputImages: metrics.inputImages,
        registeredImages: metrics.registeredImages,
        registeredRatio: metrics.registeredRatio,
        pointCount: metrics.pointCount,
        meanReprojectionError: metrics.meanReprojectionError,
        meanTrackLength: metrics.meanTrackLength,
        meanObservationsPerRegImage: metrics.meanObservationsPerRegImage,
        sparsePath: metrics.sparsePath,
        reason: null
      });
    diagnostics = diagnostics
      ? {
          ...diagnostics,
          colmapMatchStrategy:
            metrics.matchStrategy ??
            (current.sceneType === "interior" ? "sequential+loop-closure+safe-chunking" : "scene-default"),
          anchorLoopStats: metrics.anchorLoopStats ?? {
            strategy: current.sceneType === "interior" ? "sequential-loop-closure" : "scene-default",
            loopClosureEnabled: current.sceneType !== "object",
            transitiveMatchingEnabled: false,
            customAnchorPairs: 0
          }
        }
      : diagnostics;
    diagnostics = withPublicationDiagnostics(diagnostics, {
      framesUsedInSparse: metrics.registeredImageNames,
      chunkStats: metrics.chunkStats,
      mergeConfidence: metrics.mergeConfidence
    });
    for (const downgrade of metrics.hardwareDowngrades) {
      diagnostics = withHardwareDowngradeDiagnostics(diagnostics, downgrade);
    }

    await this.update(jobId, { diagnostics });

    for (const downgrade of metrics.hardwareDowngrades) {
      await this.update(jobId, {}, `Downgrade de hardware em ${downgrade.stage}: ${downgrade.from} -> ${downgrade.to}. ${downgrade.reason}`);
    }

    return metrics;
  }

  private async runMeshroom(job: JobRecord, executable: string, processingInputDir: string): Promise<void> {
    try {
      for (let attemptIndex = 0; attemptIndex < PIPELINE_ATTEMPTS.length; attemptIndex += 1) {
        const profile = PIPELINE_ATTEMPTS[attemptIndex]!;
        const currentJob = this.jobs.get(job.id);
        if (!currentJob || currentJob.status === "cancelled") {
          return;
        }

        let attemptDiagnostics = withPipelineAttempt(currentJob.diagnostics, profile);
        const budget = currentJob.diagnostics?.resourceBudget ?? null;
        if (currentJob.sceneType === "interior" && budget && attemptDiagnostics) {
          const baseDownscale = profile === "quality" ? 1 : 2;
          const baseMaxTCams = profile === "quality" ? 10 : 8;
          const alreadyHasMeshroomDowngrade = attemptDiagnostics.hardwareDowngrades.some(
            (downgrade) => downgrade.stage === "meshroom" && downgrade.reason.includes(`perfil ${profile}`)
          );

          if (!alreadyHasMeshroomDowngrade) {
            if (budget.meshroomDepthMapDownscale > baseDownscale) {
              attemptDiagnostics = withHardwareDowngradeDiagnostics(
                attemptDiagnostics,
                createHardwareDowngrade(
                  "meshroom",
                  `DepthMap.downscale=${baseDownscale}`,
                  `DepthMap.downscale=${budget.meshroomDepthMapDownscale}`,
                  `pressao de VRAM/RAM no perfil ${profile}`
                )
              );
            }
            if (budget.meshroomDepthMapMaxTCams < baseMaxTCams) {
              attemptDiagnostics = withHardwareDowngradeDiagnostics(
                attemptDiagnostics,
                createHardwareDowngrade(
                  "meshroom",
                  `DepthMap.maxTCams=${baseMaxTCams}`,
                  `DepthMap.maxTCams=${budget.meshroomDepthMapMaxTCams}`,
                  `pressao de VRAM/RAM no perfil ${profile}`
                )
              );
            }
            if (budget.meshingScale < 1) {
              attemptDiagnostics = withHardwareDowngradeDiagnostics(
                attemptDiagnostics,
                createHardwareDowngrade(
                  "meshing",
                  "100%",
                  `${Math.round(budget.meshingScale * 100)}%`,
                  `pressao de RAM no perfil ${profile}`
                )
              );
            }
          }
        }

        await this.update(
          job.id,
          {
            status: "running",
            currentStage: attemptIndex === 0 ? "Inicializando pipeline" : "Reprocessando em modo seguro",
            progress: createProgress(6, 0, 1),
            diagnostics: attemptDiagnostics
          },
          attemptIndex === 0
            ? `Iniciando tentativa ${attemptIndex + 1}/${PIPELINE_ATTEMPTS.length} com perfil ${profile}.`
            : "A primeira tentativa falhou; reiniciando com um perfil de pipeline mais conservador."
        );

        const attempt = await this.executeMeshroomAttempt(job.id, executable, profile, processingInputDir);
        const latest = this.jobs.get(job.id);
        if (!latest || latest.status === "cancelled") {
          return;
        }

        if (attempt.launchError) {
          await this.update(job.id, {
            status: "failed",
            currentStage: "Falha ao iniciar",
            finishedAt: new Date().toISOString(),
            error: attempt.launchError.message,
            diagnostics: withFailureDiagnostics(
              withPipelineAttempt(latest.diagnostics, profile),
              "process-start",
              attempt.launchError.message
            )
          }, `Falha ao iniciar o processo: ${attempt.launchError.message}`);
          return;
        }

        if (attempt.exitCode === 0) {
          await this.update(job.id, {
            status: "exporting",
            currentStage: "Organizando artefatos",
            progress: createProgress(97, TOTAL_PIPELINE_STEPS, TOTAL_PIPELINE_STEPS),
            diagnostics: withPipelineAttempt(latest.diagnostics, profile)
          }, "Pipeline concluido; organizando artefatos finais.");

          try {
            const prepared = await this.prepareArtifacts(job.id);
            if (prepared.rejection) {
              await this.rejectJob(job.id, prepared.rejection.category, prepared.rejection.reason, prepared.rejection.reason);
              return;
            }

            await this.update(job.id, {
              status: "completed",
              currentStage: "Concluido",
              finishedAt: new Date().toISOString(),
              error: null,
              manifest: prepared.manifest,
              progress: createProgress(100, TOTAL_PIPELINE_STEPS, TOTAL_PIPELINE_STEPS),
              diagnostics: withPipelineAttempt(this.jobs.get(job.id)?.diagnostics ?? latest.diagnostics, profile)
            }, "Artefatos finais gerados com sucesso.");
          } catch (error) {
            const message = error instanceof Error ? error.message : "Falha desconhecida na exportacao.";
            const assessment = classifyMeshroomFailure(this.jobs.get(job.id)?.logs ?? latest.logs, message);
            const diagnostics = withFailureDiagnostics(
              withPipelineAttempt(this.jobs.get(job.id)?.diagnostics ?? latest.diagnostics, profile),
              assessment.category,
              assessment.reason
            );

            if (attemptIndex === 0 && assessment.retryableWithSafeProfile) {
              await this.update(job.id, {
                status: "validating",
                currentStage: "Reprocessando em modo seguro",
                progress: createProgress(4, 0, 1),
                diagnostics: withFallbackDiagnostics(diagnostics, "pipeline", "quality -> safe")
              }, `A exportacao falhou na regulagem de qualidade: ${assessment.reason}`);
              continue;
            }

            await this.update(job.id, {
              status: "failed",
              currentStage: "Falha na exportacao",
              finishedAt: new Date().toISOString(),
              error: assessment.reason,
              diagnostics
            }, message);
          }

          return;
        }

        const assessment = classifyMeshroomFailure(
          this.jobs.get(job.id)?.logs ?? latest.logs,
          `Meshroom finalizou com codigo ${attempt.exitCode}.`
        );
        const diagnostics = withFailureDiagnostics(
          withPipelineAttempt(this.jobs.get(job.id)?.diagnostics ?? latest.diagnostics, profile),
          assessment.category,
          assessment.reason
        );

        if (attemptIndex === 0 && assessment.retryableWithSafeProfile) {
          await this.update(job.id, {
            status: "validating",
            currentStage: "Reprocessando em modo seguro",
            progress: createProgress(4, 0, 1),
            diagnostics: withFallbackDiagnostics(diagnostics, "pipeline", "quality -> safe")
          }, `A tentativa em perfil ${profile} falhou: ${assessment.reason}`);
          continue;
        }

        await this.update(job.id, {
          status: "failed",
          currentStage: "Falha no processamento",
          finishedAt: new Date().toISOString(),
          error: assessment.reason,
          diagnostics
        }, `Meshroom retornou codigo ${attempt.exitCode}.`);
        return;
      }
    } finally {
      void this.processNext();
    }
  }

  private async completeRecoveredArtifacts(jobId: string): Promise<void> {
    const latest = this.jobs.get(jobId);
    if (!latest) {
      return;
    }

    const profile = latest.diagnostics?.activeProfile ?? "quality";
    try {
      await this.update(
        jobId,
        {},
        "Recuperacao: pulando nova tentativa de Gaussian Splatting e finalizando a publicacao com a malha existente."
      );
      const prepared = await this.prepareArtifacts(jobId, { skipSplat: true });
      if (prepared.rejection) {
        await this.rejectJob(jobId, prepared.rejection.category, prepared.rejection.reason, prepared.rejection.reason);
        return;
      }

      await this.update(
        jobId,
        {
          status: "completed",
          currentStage: "Concluido",
          finishedAt: new Date().toISOString(),
          error: null,
          manifest: prepared.manifest,
          progress: createProgress(100, TOTAL_PIPELINE_STEPS, TOTAL_PIPELINE_STEPS),
          diagnostics: withPipelineAttempt(this.jobs.get(jobId)?.diagnostics ?? latest.diagnostics, profile)
        },
        "Artefatos finais gerados com sucesso apos recuperacao."
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha desconhecida na exportacao recuperada.";
      const assessment = classifyMeshroomFailure(this.jobs.get(jobId)?.logs ?? latest.logs, message);
      await this.update(
        jobId,
        {
          status: "failed",
          currentStage: "Falha ao exportar",
          finishedAt: new Date().toISOString(),
          error: assessment.reason,
          diagnostics: withFailureDiagnostics(
            withPipelineAttempt(this.jobs.get(jobId)?.diagnostics ?? latest.diagnostics, profile),
            assessment.category,
            assessment.reason
          )
        },
        assessment.reason
      );
    }
  }

  private async executeMeshroomAttempt(
    jobId: string,
    executable: string,
    profile: PipelineProfile,
    processingInputDir: string
  ): Promise<{ exitCode: number | null; launchError: Error | null }> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { exitCode: null, launchError: new Error("Job nao encontrado.") };
    }

    await removeDirectory(job.workspaceDir);
    await ensureDir(job.workspaceDir);
    const args = await buildMeshroomArgs(
      processingInputDir,
      job.workspaceDir,
      job.sceneType,
      executable,
      profile,
      job.diagnostics?.resourceBudget ?? null
    );
    const child = spawn(executable, args, {
      cwd: dirname(executable),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    this.activeProcess = { jobId, child };
    await this.update(jobId, {}, `Comando: ${basename(executable)} ${args.join(" ")}`);
    this.startStageMonitor(jobId);

    const forward = async (stream: NodeJS.ReadableStream, label: string): Promise<void> => {
      const reader = createInterface({ input: stream });
      for await (const rawLine of reader) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        const stage = detectStage(line);
        await this.update(jobId, stage ? { currentStage: stage } : {}, `[${label}] ${line}`);
      }
    };

    const stdoutPromise = forward(child.stdout, "out");
    const stderrPromise = forward(child.stderr, "err");

    const result = await new Promise<{ exitCode: number | null; launchError: Error | null }>((resolvePromise) => {
      child.once("error", (error) => {
        resolvePromise({ exitCode: null, launchError: error });
      });

      child.once("close", (code) => {
        resolvePromise({ exitCode: code, launchError: null });
      });
    });

    this.activeProcess = null;
    this.stopStageMonitor();
    await Promise.allSettled([stdoutPromise, stderrPromise]);
    return result;
  }

  private async prepareArtifacts(jobId: string, options?: { skipSplat?: boolean }): Promise<PreparedArtifacts> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error("Job nao encontrado.");
    }

    await removeDirectory(job.artifactsDir);
    await ensureDir(job.artifactsDir);
    const objFiles = (await listFilesRecursive(job.workspaceDir)).filter(
      (file) => extname(file).toLowerCase() === ".obj"
    );

    if (!objFiles.length) {
      throw new Error("Nenhuma malha OBJ foi encontrada no output do Meshroom.");
    }

    const scored = await Promise.all(
      objFiles.map(async (file) => {
        const mtlPath = await resolveObjMtlPath(file);
        const hasTexture = await hasDiffuseTextureMap(mtlPath);
        return {
          file,
          hasTexture,
          score: (hasTexture ? 2000 : 0) + (basename(file).toLowerCase() === "texturedmesh.obj" ? 1000 : 0),
          size: await getFileSize(file)
        };
      })
    );

    scored.sort((a, b) => b.score - a.score || b.size - a.size);
    if (job.sceneType === "interior" && !scored.some((item) => item.hasTexture)) {
      throw new Error("Texturizacao do Meshroom nao gerou OBJ/MTL com textura fotografica valida.");
    }
    const chosenObj = scored[0].file;
    const sourceDir = dirname(chosenObj);
    const modelDir = join(job.artifactsDir, "model");
    await copyDirectoryRecursive(sourceDir, modelDir);

    const copiedRealObj = join(modelDir, basename(chosenObj));
    const realMtlPath = join(modelDir, `${basename(chosenObj, extname(chosenObj))}.mtl`);
    await this.normalizeTexturesForWeb(modelDir);
    if (process.env.DESIGNER3D_ENABLE_TEXTURE_SHARPEN === "1") {
      const sharpness = await enhanceTextureSharpness(modelDir, job.sceneType);
      if (sharpness.processedTextures > 0) {
        await this.update(job.id, {}, `Nitidez de textura aplicada em ${sharpness.processedTextures} mapa(s) difuso(s).`);
      }
      if (sharpness.errors.length > 0) {
        await this.update(job.id, {}, `Aviso: ${sharpness.errors.length} textura(s) nao puderam receber nitidez adicional.`);
      }
    }

    const meshroomCameraPoses = job.sceneType === "interior" ? await findMeshroomCameraPoseSet(job.workspaceDir) : null;
    if (job.sceneType === "interior" && !meshroomCameraPoses) {
      await this.update(
        job.id,
        {
          diagnostics: withFallbackDiagnostics(
            this.jobs.get(job.id)?.diagnostics ?? job.diagnostics,
            "pipeline",
            "classificacao interior/casca sem cameras.sfm -> best-effort"
          )
        },
        "Aviso: cameras.sfm do Meshroom nao encontrado; preservando faces ambiguas como interior."
      );
    }
    const faithfulMesh = await prepareFaithfulMeshArtifact(copiedRealObj, modelDir, job.sceneType, {
      cameraPoses: meshroomCameraPoses
    });
    const faithfulMtlPath = join(modelDir, `${basename(faithfulMesh.objPath, extname(faithfulMesh.objPath))}.mtl`);
    const faithfulUsesOwnMtl = await pathExists(faithfulMtlPath);
    const faithfulResolvedMtlPath = faithfulUsesOwnMtl ? faithfulMtlPath : ((await pathExists(realMtlPath)) ? realMtlPath : null);
    const webTextureAsset = await createWebTextureAsset(modelDir, faithfulMesh.objPath, faithfulResolvedMtlPath);

    const realGlbPath = join(modelDir, `${basename(copiedRealObj, extname(copiedRealObj))}.glb`);
    const faithfulGlbPath = join(modelDir, `${basename(faithfulMesh.objPath, extname(faithfulMesh.objPath))}.glb`);
    let realGlbUrl: string | null = null;
    let faithfulGlbUrl: string | null = null;

    try {
      await this.createGlbArtifact(copiedRealObj, realGlbPath);
      realGlbUrl = `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(realGlbPath))}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha ao converter a malha original para GLB.";
      await this.update(job.id, {}, `Aviso: ${message}`);
    }

    try {
      await this.createGlbArtifact(faithfulMesh.objPath, faithfulGlbPath);
      faithfulGlbUrl = `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(faithfulGlbPath))}`;
      await this.update(job.id, {}, "Artefato fiel publicado com sucesso.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha ao converter a malha fiel para GLB.";
      await this.update(job.id, {}, `Aviso: ${message}`);
    }

    let structuredScene = await buildStructuredSceneFromObj(faithfulMesh.objPath, job.sceneType);
    if (structuredScene) {
      structuredScene = {
        ...structuredScene,
        referenceFrame: structuredScene.referenceFrame,
        stats: {
          ...structuredScene.stats,
          removedComponents: faithfulMesh.removedComponents,
          removedFaces: faithfulMesh.removedFaces
        }
      };
      await writeJsonFile(join(modelDir, "structured-scene.json"), structuredScene);
    }

    let cleanGlbUrl: string | null = null;
    const referenceFrame = structuredScene?.referenceFrame ?? faithfulMesh.referenceFrame ?? null;
    const currentPublishMode = this.jobs.get(job.id)?.diagnostics?.publishMode ?? job.diagnostics?.publishMode ?? "final";
    let referenceGate = decideReferenceFramePublishMode(job.sceneType, currentPublishMode, referenceFrame);
    if (structuredScene && referenceGate.accepted) {
      try {
        const cleanObj = await exportStructuredSceneToObj(structuredScene, modelDir);
        const cleanGlbPath = join(modelDir, "clean-layout.glb");
        await this.createGlbArtifact(cleanObj.objPath, cleanGlbPath);
        cleanGlbUrl = `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(cleanGlbPath))}`;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Falha ao gerar o layout limpo.";
        await this.update(job.id, {}, `Aviso: ${message}`);
      }
    }

    const surfaceCloud =
      job.sceneType === "interior"
        ? null
        : await buildSurfaceCloudFromObj(faithfulMesh.objPath, job.sceneType, join(modelDir, "surface-cloud.ply"));
    const surfaceCloudUrl = surfaceCloud ? `/api/jobs/${job.id}/artifacts/model/surface-cloud.ply` : null;

    const skipSplat = options?.skipSplat ?? false;
    const splatExecutable = skipSplat ? null : await resolveGaussianSplatExecutable();
    const colmapCaptureDir = join(getColmapWorkspace(job), "capture");
    const splatArtifact =
      !skipSplat && (await pathExists(colmapCaptureDir))
        ? await tryGenerateGaussianSplat(splatExecutable, colmapCaptureDir, job.artifactsDir)
        : null;
    if (!splatArtifact && splatExecutable) {
      await this.update(
        job.id,
        {
          diagnostics: withFallbackDiagnostics(this.jobs.get(job.id)?.diagnostics ?? job.diagnostics, "faithful", "splat -> mesh")
        },
        "Gaussian Splatting nao convergiu neste conjunto; Meshroom sera publicado somente como best-effort."
      );
    } else if (!splatArtifact) {
      await this.update(
        job.id,
        {
          diagnostics: withFallbackDiagnostics(this.jobs.get(job.id)?.diagnostics ?? job.diagnostics, "faithful", "splat indisponivel -> mesh")
        },
        "Backend de Gaussian Splatting nao encontrado; Meshroom sera publicado somente como best-effort."
      );
    }

    const artifactEvaluation = await evaluateArtifactCandidates({
      sceneType: job.sceneType,
      modelDir,
      meshCandidates: [
        {
          id: "meshroom-baseline",
          label: "Meshroom baseline Teste8-compatible",
          objPath: copiedRealObj,
          mtlPath: (await pathExists(realMtlPath)) ? realMtlPath : null
        },
        {
          id: "faithful-clean",
          label: "Malha fiel limpa",
          objPath: faithfulMesh.objPath,
          mtlPath: faithfulResolvedMtlPath
        },
        ...(webTextureAsset
          ? [
              {
                id: "faithful-web" as const,
                label: "Reconstrucao fiel web segura",
                objPath: webTextureAsset.objPath,
                mtlPath: webTextureAsset.mtlPath
              }
            ]
          : [])
      ],
      splatCandidate: splatArtifact
        ? {
            id: "splat",
            label: "Gaussian Splatting",
            splatPath: splatArtifact.splatPath,
            viewerUrl: splatArtifact.viewerPath ? toArtifactUrl(job.id, job.artifactsDir, splatArtifact.viewerPath) : null
          }
        : null,
      atlasStats: webTextureAsset?.atlasStats ?? {
        generatedAtlases: 0,
        maxAtlasSide: 0,
        downscaledTextures: 0,
        preservedOriginalTextures: 0
      },
      removedComponents: faithfulMesh.removedComponents,
      removedFaces: faithfulMesh.removedFaces,
      interiorVolumeStats: faithfulMesh.interiorVolumeStats
    });

    if (job.sceneType === "interior" && referenceGate.publishMode === "final" && artifactEvaluation.selectedCandidate !== "splat") {
      referenceGate = {
        accepted: true,
        publishMode: "best-effort",
        confidenceLabel: "media",
        category: null,
        reason: "Interior sem splat renderizavel: Meshroom fica apenas como best-effort, nao como reconstrucao fiel final."
      };
      await this.update(
        job.id,
        {
          diagnostics: withFallbackDiagnostics(
            this.jobs.get(job.id)?.diagnostics ?? job.diagnostics,
            "faithful",
            "splat indisponivel -> Meshroom best-effort"
          )
        },
        referenceGate.reason ?? undefined
      );
    }

    let selectedFaithfulGlbUrl = faithfulGlbUrl;
    const selectedFaithfulMtlPath = artifactEvaluation.selectedMesh.mtlPath;
    if (artifactEvaluation.selectedMesh.objPath === copiedRealObj) {
      selectedFaithfulGlbUrl = realGlbUrl;
    } else if (webTextureAsset && artifactEvaluation.selectedMesh.objPath === webTextureAsset.objPath) {
      const webGlbPath = join(modelDir, `${basename(webTextureAsset.objPath, extname(webTextureAsset.objPath))}.glb`);
      try {
        await this.createGlbArtifact(webTextureAsset.objPath, webGlbPath);
        selectedFaithfulGlbUrl = `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(webGlbPath))}`;
        await this.update(job.id, {}, "Artefato fiel web-safe publicado com sucesso.");
      } catch (error) {
        const message = error instanceof Error ? error.message : "Falha ao converter a malha fiel web-safe para GLB.";
        await this.update(job.id, {}, `Aviso: ${message}`);
      }
    }

    await this.update(job.id, {}, artifactEvaluation.decisionReason);

    const faithfulAsset: FaithfulAsset = artifactEvaluation.selectedSplat && splatArtifact
      ? {
          type: "splat",
          splatUrl: toArtifactUrl(job.id, job.artifactsDir, splatArtifact.splatPath),
          previewImageUrl: splatArtifact.previewImagePath
            ? toArtifactUrl(job.id, job.artifactsDir, splatArtifact.previewImagePath)
            : null,
          viewerUrl: splatArtifact.viewerPath ? toArtifactUrl(job.id, job.artifactsDir, splatArtifact.viewerPath) : null,
          fallbackMesh: {
            type: "mesh",
            objUrl: `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(artifactEvaluation.selectedMesh.objPath))}`,
            mtlUrl: selectedFaithfulMtlPath
              ? `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(selectedFaithfulMtlPath))}`
              : null,
            glbUrl: selectedFaithfulGlbUrl,
            fileName: basename(artifactEvaluation.selectedMesh.objPath)
          }
        }
      : {
          type: "mesh",
          objUrl: `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(artifactEvaluation.selectedMesh.objPath))}`,
          mtlUrl: selectedFaithfulMtlPath
            ? `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(selectedFaithfulMtlPath))}`
            : null,
          glbUrl: selectedFaithfulGlbUrl,
          fileName: basename(artifactEvaluation.selectedMesh.objPath)
        };

    const realAsset = {
      type: "mesh" as const,
      objUrl: `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(copiedRealObj))}`,
      mtlUrl: (await pathExists(realMtlPath))
        ? `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(realMtlPath))}`
        : null,
      glbUrl: realGlbUrl,
      fileName: basename(copiedRealObj)
    };

    const cleanAsset = {
      glbUrl: cleanGlbUrl,
      structuredSceneUrl: referenceGate.accepted && structuredScene ? `/api/jobs/${job.id}/artifacts/model/structured-scene.json` : null,
      fileName: cleanGlbUrl ? "clean-layout.glb" : null
    };

    const zipPath = join(job.artifactsDir, "original.zip");
    await this.createZip(modelDir, zipPath);

    const diagnosticsWithGeometry = withGeometryDiagnostics(this.jobs.get(job.id)?.diagnostics ?? job.diagnostics, {
      referenceFrameConfidence: referenceFrame?.confidence ?? 0,
      removedComponents: faithfulMesh.removedComponents,
      removedFaces: faithfulMesh.removedFaces,
      interiorVolumeStats: faithfulMesh.interiorVolumeStats
    });
    const diagnosticsWithArtifacts = withArtifactDiagnostics(diagnosticsWithGeometry, {
      textureStats: artifactEvaluation.textureStats,
      atlasStats: webTextureAsset?.atlasStats ?? {
        generatedAtlases: artifactEvaluation.textureStats.webAtlasCount,
        maxAtlasSide: artifactEvaluation.textureStats.webMaxTextureSide,
        downscaledTextures: 0,
        preservedOriginalTextures: artifactEvaluation.textureStats.webAtlasCount
      },
      interiorFaceCoverage: artifactEvaluation.textureStats.interiorFaceCoverage,
      exteriorNeutralizedFaces: artifactEvaluation.textureStats.exteriorNeutralizedFaces,
      seamScore: artifactEvaluation.textureStats.seamScore,
      holeStats: artifactEvaluation.holeStats,
      renderability: artifactEvaluation.renderability,
      baselineComparison: artifactEvaluation.baselineComparison,
      candidateDecisionReason: artifactEvaluation.decisionReason
    });
    const diagnosticsWithPublication = withPublicationDiagnostics(diagnosticsWithArtifacts, {
      publishMode: referenceGate.publishMode,
      confidenceLabel: referenceGate.confidenceLabel
    });
    await this.update(job.id, {
      diagnostics: diagnosticsWithPublication
    });
    const reportUrl = await this.publishDiagnosticsReport(job.id);

    const manifest: JobManifest = {
      type: "obj",
      faithfulAsset,
      realAsset,
      cleanAsset,
      artifactCandidates: artifactEvaluation.candidates,
      selectedCandidate: artifactEvaluation.selectedCandidate,
      qualityReportUrl: reportUrl ?? `/api/jobs/${job.id}/artifacts/model/quality-report.json`,
      textureReportUrl: `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(artifactEvaluation.textureReportPath))}`,
      visualReportUrl: `/api/jobs/${job.id}/artifacts/model/${encodeURIComponent(basename(artifactEvaluation.visualReportPath))}`,
      viewerCompatibility: artifactEvaluation.viewerCompatibility,
      referenceFrame,
      publishMode: referenceGate.publishMode,
      confidenceLabel: referenceGate.confidenceLabel,
      objUrl: faithfulAsset.type === "mesh" ? faithfulAsset.objUrl : faithfulAsset.fallbackMesh?.objUrl ?? realAsset.objUrl,
      mtlUrl: faithfulAsset.type === "mesh" ? faithfulAsset.mtlUrl : faithfulAsset.fallbackMesh?.mtlUrl ?? realAsset.mtlUrl,
      glbUrl: faithfulAsset.type === "mesh" ? faithfulAsset.glbUrl : faithfulAsset.fallbackMesh?.glbUrl ?? realAsset.glbUrl,
      downloadUrl: `/api/jobs/${job.id}/download/original`,
      structuredSceneUrl: cleanAsset.structuredSceneUrl,
      surfaceCloudUrl,
      generatedAt: new Date().toISOString(),
      fileName: faithfulAsset.type === "mesh" ? faithfulAsset.fileName : faithfulAsset.fallbackMesh?.fileName ?? realAsset.fileName
    };

    if (!referenceGate.accepted) {
      await this.update(job.id, { zipPath }, "ZIP original gerado com sucesso.");
      await this.cleanupRetention();
      return {
        manifest: null,
        rejection: {
          category: referenceGate.category ?? "reference-frame",
          reason: referenceGate.reason ?? "A referencia espacial final ficou insuficiente."
        }
      };
    }

    await writeFile(join(job.artifactsDir, "model-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    await this.update(job.id, { zipPath }, "ZIP original gerado com sucesso.");
    await this.cleanupRetention();
    return {
      manifest,
      rejection: null
    };
  }

  private async createZip(sourceDir: string, zipPath: string): Promise<void> {
    await ensureDir(dirname(zipPath));
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const output = createWriteStream(zipPath);
      const archive = archiver("zip", { store: true, zlib: { level: 0 } });
      output.on("error", (error: Error) => rejectPromise(error));
      output.on("close", () => resolvePromise());
      archive.on("error", (error: Error) => rejectPromise(error));
      archive.pipe(output);
      archive.directory(sourceDir, false);
      void archive.finalize();
    });
  }

  private async createGlbArtifact(objPath: string, glbPath: string): Promise<void> {
    const result = await obj2gltf(objPath, {
      binary: true
    });
    const buffer = (() => {
      if (Buffer.isBuffer(result)) {
        return result;
      }
      if (typeof result === "string") {
        return Buffer.from(result);
      }
      if (result instanceof ArrayBuffer) {
        return Buffer.from(new Uint8Array(result));
      }
      return Buffer.from(result);
    })();
    await writeFile(glbPath, buffer);
  }

  private async normalizeTexturesForWeb(modelDir: string): Promise<void> {
    const files = await listFilesRecursive(modelDir);
    const exrFiles = files.filter((file) => extname(file).toLowerCase() === ".exr");
    if (!exrFiles.length) {
      return;
    }

    for (const exrFile of exrFiles) {
      const pngFile = exrFile.replace(/\.exr$/i, ".png");
      if (!(await pathExists(pngFile))) {
        await execFileAsync("ffmpeg", ["-y", "-i", exrFile, pngFile], { windowsHide: true });
      }
    }

    const mtlFiles = files.filter((file) => extname(file).toLowerCase() === ".mtl");
    for (const mtlFile of mtlFiles) {
      const raw = await readFile(mtlFile, "utf8");
      const normalized = raw.replace(/\.exr\b/gi, ".png");
      if (normalized !== raw) {
        await writeFile(mtlFile, normalized, "utf8");
      }
    }
  }

  private emit(job: JobRecord): void {
    this.events.emit(`job:${job.id}`, toEvent(job));
  }

  private startStageMonitor(jobId: string): void {
    this.stopStageMonitor();

    const tick = async (): Promise<void> => {
      try {
        const current = this.jobs.get(jobId);
        if (!current || current.status !== "running") {
          return;
        }

        const snapshot = await inspectPipelineProgress(current.workspaceDir);
        const patch: Partial<JobRecord> = {};

        if (snapshot.currentStage !== current.currentStage) {
          patch.currentStage = snapshot.currentStage;
        }

        if (!sameProgress(snapshot.progress, current.progress)) {
          patch.progress = snapshot.progress;
        }

        if (Object.keys(patch).length) {
          await this.update(jobId, patch);
        }
      } catch {
        // best effort monitor
      }
    };

    void tick();
    this.stageTimer = setInterval(() => {
      void tick();
    }, 5000);
  }

  private stopStageMonitor(): void {
    if (!this.stageTimer) {
      return;
    }

    clearInterval(this.stageTimer);
    this.stageTimer = null;
  }

  private async cleanupRetention(): Promise<void> {
    const sorted = [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const removable = sorted.filter((job) => ["completed", "failed", "cancelled"].includes(job.status)).slice(maxRetainedJobs);

    for (const job of removable) {
      this.jobs.delete(job.id);
      await removeDirectory(join(jobsDir, job.id));
      const scratchJobDir = dirname(job.workspaceDir);
      if (scratchJobDir !== join(jobsDir, job.id)) {
        await removeDirectory(scratchJobDir);
      }
    }
  }

  private async update(jobId: string, patch: Partial<JobRecord>, logLine?: string): Promise<void> {
    const current = this.jobs.get(jobId);
    if (!current) {
      return;
    }

    const nextStatus = patch.status ?? current.status;
    const nextProgress = patch.progress ?? defaultProgress(nextStatus, current.progress);

    let next: JobRecord = {
      ...current,
      ...patch,
      progress: nextProgress,
      updatedAt: new Date().toISOString(),
      logs: logLine ? [...current.logs, logLine].slice(-LOG_LIMIT) : current.logs
    };

    if (
      ["completed", "failed", "rejected", "cancelled"].includes(next.status) &&
      next.diagnostics &&
      !next.diagnostics.reportUrl
    ) {
      const reportUrl = await writeQualityReportArtifact(next);
      next = {
        ...next,
        diagnostics: {
          ...next.diagnostics,
          reportUrl
        }
      };
    }

    this.jobs.set(jobId, next);
    await this.persist(next);
    this.emit(next);
  }

  private async persist(job: JobRecord): Promise<void> {
    await writeJsonFile(join(jobsDir, job.id, JOB_FILE), job);
  }
}
