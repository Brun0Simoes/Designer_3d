import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { workspaceRoot } from "./config.js";

const execFileAsync = promisify(execFile);

export interface GaussianSplatExecutable {
  python: string;
  script: string;
}

export interface GaussianSplatArtifact {
  splatPath: string;
  previewImagePath: string | null;
  viewerPath: string | null;
}

export interface GaussianSplatReadiness {
  python: string | null;
  trainScript: string | null;
  viewerBinary: string | null;
  ready: boolean;
  detail: string;
}

const scriptCandidates = [
  process.env.DESIGNER3D_GAUSSIAN_TRAIN ?? "",
  join(workspaceRoot, "GaussianSplatting", "train.py"),
  join(workspaceRoot, "gaussian-splatting", "train.py")
].filter(Boolean);

async function isAccessible(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolvePythonBinary(): Promise<string | null> {
  for (const candidate of [process.env.PYTHON ?? "", "python", "py"]) {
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

async function resolveSplatTransformBinary(): Promise<string | null> {
  const binaryName = process.platform === "win32" ? "splat-transform.cmd" : "splat-transform";
  const candidates = [
    process.env.DESIGNER3D_SPLAT_TRANSFORM ?? "",
    join(workspaceRoot, "node_modules", ".bin", binaryName),
    join(workspaceRoot, "apps", "server", "node_modules", ".bin", binaryName),
    "splat-transform"
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      await execSplatTransform(candidate, ["--version"], 8000);
      return candidate;
    } catch {
      // try next
    }
  }

  return null;
}

async function checkTrainScript(python: string, script: string): Promise<{ ok: true; detail: string } | { ok: false; detail: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(python, [script, "--check"], {
      timeout: 120000,
      windowsHide: true
    });
    const detail = `${stdout}${stderr}`.trim();
    return {
      ok: true,
      detail: detail || "Backend fiel validado."
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      detail: `Falha ao validar train.py: ${message}`
    };
  }
}

async function execSplatTransform(binary: string, args: string[], timeout: number): Promise<void> {
  if (process.platform === "win32" && binary.toLowerCase().endsWith(".cmd")) {
    await execFileAsync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", binary, ...args], {
      timeout,
      windowsHide: true
    });
    return;
  }

  await execFileAsync(binary, args, { timeout, windowsHide: true });
}

export async function resolveGaussianSplatExecutable(): Promise<GaussianSplatExecutable | null> {
  const python = await resolvePythonBinary();
  if (!python) {
    return null;
  }

  for (const candidate of scriptCandidates) {
    const script = resolve(candidate);
    if (await isAccessible(script)) {
      const readiness = await checkTrainScript(python, script);
      return readiness.ok ? { python, script } : null;
    }
  }

  return null;
}

export async function getGaussianSplatReadiness(): Promise<GaussianSplatReadiness> {
  const [python, viewerBinary] = await Promise.all([resolvePythonBinary(), resolveSplatTransformBinary()]);
  let trainScript: string | null = null;
  for (const candidate of scriptCandidates) {
    const script = resolve(candidate);
    if (await isAccessible(script)) {
      trainScript = script;
      break;
    }
  }

  if (!python) {
    return {
      python: null,
      trainScript,
      viewerBinary,
      ready: false,
      detail: "Python nao esta disponivel para treinar Gaussian Splatting."
    };
  }

  if (!trainScript) {
    return {
      python,
      trainScript: null,
      viewerBinary,
      ready: false,
      detail: "Script de treino Gaussian Splatting nao encontrado. Configure DESIGNER3D_GAUSSIAN_TRAIN ou coloque train.py em GaussianSplatting/."
    };
  }

  if (!viewerBinary) {
    return {
      python,
      trainScript,
      viewerBinary: null,
      ready: false,
      detail: "splat-transform nao esta disponivel; sem viewer HTML local o splat nao pode ser publicado como fiel."
    };
  }

  const trainerCheck = await checkTrainScript(python, trainScript);
  if (!trainerCheck.ok) {
    return {
      python,
      trainScript,
      viewerBinary,
      ready: false,
      detail: trainerCheck.detail
    };
  }

  return {
    python,
    trainScript,
    viewerBinary,
    ready: true,
    detail: `Backend fiel pronto: ${trainerCheck.detail}`
  };
}

async function createSplatViewer(splatPath: string, modelDir: string): Promise<string | null> {
  const viewerBinary = await resolveSplatTransformBinary();
  if (!viewerBinary) {
    return null;
  }

  const viewerPath = join(modelDir, "viewer.html");
  try {
    await execSplatTransform(viewerBinary, ["-w", splatPath, viewerPath], 5 * 60 * 1000);
    return (await isAccessible(viewerPath)) ? viewerPath : null;
  } catch {
    return null;
  }
}

export async function tryGenerateGaussianSplat(
  executable: GaussianSplatExecutable | null,
  inputDir: string,
  outputDir: string
): Promise<GaussianSplatArtifact | null> {
  if (!executable) {
    return null;
  }

  const modelDir = join(outputDir, "splat");
  const args = [executable.script, "-s", inputDir, "-m", modelDir];
  const child = spawn(executable.python, args, {
    cwd: basename(executable.script).toLowerCase() === "train.py" ? dirname(executable.script) : workspaceRoot,
    stdio: "ignore",
    windowsHide: true
  });

  const exitCode = await new Promise<number | null>((resolvePromise) => {
    child.once("close", resolvePromise);
    child.once("error", () => resolvePromise(null));
  });

  if (exitCode !== 0) {
    return null;
  }

  const splatPath = join(modelDir, "point_cloud", "iteration_30000", "point_cloud.ply");
  if (!(await isAccessible(splatPath))) {
    return null;
  }

  const viewerPath = await createSplatViewer(splatPath, modelDir);
  const previewImagePath = join(modelDir, "preview.png");
  return {
    splatPath,
    previewImagePath: (await isAccessible(previewImagePath)) ? previewImagePath : null,
    viewerPath
  };
}
