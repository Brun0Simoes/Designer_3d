import { execFile, spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { workspaceRoot } from "./config.js";
import { createHardwareDowngrade } from "./resource-budget.js";
import type { AnchorLoopStats, ChunkStats, HardwareDowngrade, ResourceBudget, SceneType } from "./types.js";

const execFileAsync = promisify(execFile);
const scriptPath = join(workspaceRoot, "apps", "server", "scripts", "run_colmap_capture.py");
const MAX_FAILURE_SUMMARY_LENGTH = 2200;
const MAX_CAPTURED_OUTPUT_LENGTH = 12000;
const defaultGsplatRoot = resolve(process.env.DESIGNER3D_GSPLAT_ROOT ?? join(process.env.USERPROFILE ?? "", ".designer3d", "gsplat"));
const defaultGsplatPython = resolve(defaultGsplatRoot, "venv", "Scripts", "python.exe");

export interface ColmapBackend {
  python: string;
  script: string;
  backend: "pycolmap";
}

export interface ColmapCaptureMetrics {
  backend: "pycolmap";
  inputImages: number;
  registeredImages: number;
  registeredRatio: number;
  pointCount: number;
  meanReprojectionError: number | null;
  meanTrackLength: number | null;
  meanObservationsPerRegImage: number | null;
  captureDir: string;
  sparsePath: string | null;
  pointsPlyPath: string | null;
  registeredImageNames: string[];
  chunkStats: ChunkStats | null;
  mergeConfidence: number;
  matchStrategy: string | null;
  anchorLoopStats: AnchorLoopStats | null;
  maxImageSize: number;
  device: string | null;
  hardwareDowngrades: HardwareDowngrade[];
}

export interface ColmapRunOptions {
  resourceBudget: ResourceBudget | null;
  signal?: AbortSignal;
}

export function normalizeColmapFailure(reason: string): string {
  const normalized = reason.trim();
  const lower = normalized.toLowerCase();

  if (
    lower.includes("consume a lot of ram per thread") ||
    lower.includes("excedeu a memoria") ||
    lower.includes("std::bad_alloc") ||
    lower.includes("bad allocation")
  ) {
    return "A validacao geometrica do COLMAP excedeu a memoria disponivel durante a extracao de features.";
  }

  if (lower.includes("no images with matches found")) {
    return "O COLMAP nao encontrou pares suficientes de imagens com correspondencias confiaveis.";
  }

  if (lower.includes("no good initial image pair")) {
    return "O COLMAP nao encontrou um par inicial confiavel para iniciar o mapa esparso.";
  }

  return normalized;
}

function tailText(source: string, maxLength = MAX_CAPTURED_OUTPUT_LENGTH): string {
  const normalized = source.replace(/\u0000/g, "").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }

  return normalized.slice(-maxLength).trim();
}

export function summarizeColmapFailureOutput(stdout: string, stderr: string, exitCode: number | null): string {
  const combined = [tailText(stderr), tailText(stdout)].filter(Boolean).join("\n").trim();
  if (!combined) {
    return `O processo do COLMAP encerrou sem retornar metricas validas${exitCode === null ? "" : ` (exit code ${exitCode})`}.`;
  }

  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const relevant = lines.filter((line) =>
    /error|fatal|failed|exception|traceback|bad_alloc|bad allocation|out of memory|check failed|no good initial|no images with matches|could not/i.test(
      line
    )
  );
  const selected = relevant.length > 0 ? relevant.slice(-8) : lines.slice(-10);
  const summary = selected.join("\n").trim();

  if (summary.length <= MAX_FAILURE_SUMMARY_LENGTH) {
    return summary;
  }

  return summary.slice(-MAX_FAILURE_SUMMARY_LENGTH).trim();
}

function isMemoryFailure(reason: string): boolean {
  const lower = reason.toLowerCase();
  return (
    lower.includes("memoria") ||
    lower.includes("memory") ||
    lower.includes("bad_alloc") ||
    lower.includes("bad allocation") ||
    lower.includes("consume a lot of ram")
  );
}

export function isRetryableColmapFailure(reason: string, hadPayload: boolean): boolean {
  const lower = reason.toLowerCase();
  if (isMemoryFailure(reason)) {
    return true;
  }

  if (
    lower.includes("cuda") ||
    lower.includes("gpu") ||
    lower.includes("check failed") ||
    lower.includes("fatal") ||
    lower.includes("aborted") ||
    lower.includes("access violation") ||
    lower.includes("processo do colmap encerrou sem retornar")
  ) {
    return true;
  }

  return !hadPayload && !lower.includes("no images with matches found") && !lower.includes("no good initial image pair");
}

async function isAccessible(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolvePythonBinary(): Promise<string | null> {
  for (const candidate of [process.env.DESIGNER3D_GSPLAT_PYTHON ?? "", defaultGsplatPython, process.env.PYTHON ?? "", "python", "py"]) {
    if (!candidate) {
      continue;
    }

    try {
      await execFileAsync(candidate, ["--version"], { timeout: 5000, windowsHide: true });
      return candidate;
    } catch {
      // try next
    }
  }

  return null;
}

async function terminateProcessTree(pid: number): Promise<void> {
  if (!pid) {
    return;
  }

  try {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } catch {
    // best effort
  }
}

export function tryParseJsonObject(source: string): Record<string, unknown> | null {
  const trimmed = source.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // fall through
  }

  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const candidate = line.trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) {
      continue;
    }

    try {
      return JSON.parse(candidate) as Record<string, unknown>;
    } catch {
      // try next line
    }
  }

  return null;
}

export function selectColmapPayload(
  payloads: Array<Record<string, unknown> | null>
): Record<string, unknown> | null {
  const available = payloads.filter((payload): payload is Record<string, unknown> => payload !== null);
  if (!available.length) {
    return null;
  }

  const complete = available.find((payload) => payload.status === "ok");
  if (complete) {
    return complete;
  }

  const partial = available.find((payload) => payload.status === "partial");
  if (partial) {
    return partial;
  }

  return available[0] ?? null;
}

export async function resolveColmapBackend(): Promise<ColmapBackend | null> {
  const python = await resolvePythonBinary();
  if (!python) {
    return null;
  }

  const script = resolve(scriptPath);
  if (!(await isAccessible(script))) {
    return null;
  }

  try {
    await execFileAsync(python, ["-c", "import pycolmap"], {
      timeout: 15000,
      windowsHide: true
    });
  } catch {
    return null;
  }

  return {
    python,
    script,
    backend: "pycolmap"
  };
}

export async function runColmapCapture(
  executable: ColmapBackend,
  inputDir: string,
  outputDir: string,
  sceneType: SceneType,
  options: ColmapRunOptions = { resourceBudget: null }
): Promise<ColmapCaptureMetrics> {
  if (options.signal?.aborted) {
    throw new Error("COLMAP cancelado pelo usuario.");
  }

  const maxImageSizes = options.resourceBudget?.colmapFallbackMaxImageSizes?.length
    ? options.resourceBudget.colmapFallbackMaxImageSizes
    : [2400, 2000];
  const hardwareDowngrades: HardwareDowngrade[] = [];
  let lastError: Error | null = null;

  for (const [attemptIndex, maxImageSize] of maxImageSizes.entries()) {
    const chunkSize = 24;
    const chunkOverlap = sceneType === "interior" ? 8 : 8;
    const args = [
      executable.script,
      "--image-path",
      inputDir,
      "--workspace",
      outputDir,
      "--scene-type",
      sceneType,
      "--max-image-size",
      String(maxImageSize),
      "--threads",
      String(options.resourceBudget?.cpuThreads ?? 8),
      "--chunk-size",
      String(chunkSize),
      "--chunk-overlap",
      String(chunkOverlap)
    ];

    const child = spawn(executable.python, args, {
      cwd: workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let aborted = false;
    const abortHandler = (): void => {
      aborted = true;
      void terminateProcessTree(child.pid ?? 0);
    };
    options.signal?.addEventListener("abort", abortHandler, { once: true });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));

    const exitCode = await new Promise<number | null>((resolvePromise) => {
      child.once("error", () => resolvePromise(null));
      child.once("close", resolvePromise);
    }).finally(() => {
      options.signal?.removeEventListener("abort", abortHandler);
    });

    const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
    const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();

    if (aborted || options.signal?.aborted) {
      throw new Error("COLMAP cancelado pelo usuario.");
    }

    const payload = selectColmapPayload([
      tryParseJsonObject(stdout),
      tryParseJsonObject(stderr),
      await readJsonPayload(join(outputDir, "metrics.json")),
      await readJsonPayload(join(outputDir, "partial-metrics.json"))
    ]);

    if (!payload || exitCode === null) {
      const rawReason = summarizeColmapFailureOutput(stdout, stderr, exitCode);
      const error = new Error(normalizeColmapFailure(rawReason));
      if (attemptIndex < maxImageSizes.length - 1 && isRetryableColmapFailure(error.message, false)) {
        hardwareDowngrades.push(
          createHardwareDowngrade("colmap", String(maxImageSize), String(maxImageSizes[attemptIndex + 1]), error.message)
        );
        lastError = error;
        continue;
      }
      throw error;
    }

    if (exitCode !== 0 || payload.status !== "ok") {
      const error = new Error(
        normalizeColmapFailure(
          String(
            payload.reason ??
              summarizeColmapFailureOutput(stdout, stderr, exitCode) ??
              "O pycolmap nao conseguiu montar um mapa esparso valido."
          )
        )
      );
      const canRetryPartialMap = payload.status === "partial";
      if (attemptIndex < maxImageSizes.length - 1 && (canRetryPartialMap || isRetryableColmapFailure(error.message, true))) {
        hardwareDowngrades.push(
          createHardwareDowngrade("colmap", String(maxImageSize), String(maxImageSizes[attemptIndex + 1]), error.message)
        );
        lastError = error;
        continue;
      }
      throw error;
    }

    return {
      backend: "pycolmap",
      inputImages: Number(payload.inputImages ?? 0),
      registeredImages: Number(payload.registeredImages ?? 0),
      registeredRatio: Number(payload.registeredRatio ?? 0),
      pointCount: Number(payload.pointCount ?? 0),
      meanReprojectionError:
        payload.meanReprojectionError === null || payload.meanReprojectionError === undefined
          ? null
          : Number(payload.meanReprojectionError),
      meanTrackLength:
        payload.meanTrackLength === null || payload.meanTrackLength === undefined
          ? null
          : Number(payload.meanTrackLength),
      meanObservationsPerRegImage:
        payload.meanObservationsPerRegImage === null || payload.meanObservationsPerRegImage === undefined
          ? null
          : Number(payload.meanObservationsPerRegImage),
      captureDir: String(payload.captureDir ?? ""),
      sparsePath: payload.sparsePath ? String(payload.sparsePath) : null,
      pointsPlyPath: payload.pointsPlyPath ? String(payload.pointsPlyPath) : null,
      registeredImageNames: Array.isArray(payload.registeredImageNames)
        ? payload.registeredImageNames.map(String)
        : [],
      chunkStats: payload.chunkStats && typeof payload.chunkStats === "object" ? (payload.chunkStats as unknown as ChunkStats) : null,
      mergeConfidence: Number(payload.mergeConfidence ?? 0),
      matchStrategy: payload.matchStrategy ? String(payload.matchStrategy) : null,
      anchorLoopStats:
        payload.anchorLoopStats && typeof payload.anchorLoopStats === "object"
          ? (payload.anchorLoopStats as unknown as AnchorLoopStats)
          : null,
      maxImageSize: Number(payload.maxImageSize ?? maxImageSize),
      device: payload.device ? String(payload.device) : null,
      hardwareDowngrades
    };
  }

  throw lastError ?? new Error("Falha ao executar a etapa geometrica via pycolmap.");
}

async function readJsonPayload(path: string): Promise<Record<string, unknown> | null> {
  try {
    return tryParseJsonObject(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}
