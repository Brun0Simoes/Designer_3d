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

export async function resolveGaussianSplatExecutable(): Promise<GaussianSplatExecutable | null> {
  const python = await resolvePythonBinary();
  if (!python) {
    return null;
  }

  for (const candidate of scriptCandidates) {
    const script = resolve(candidate);
    if (await isAccessible(script)) {
      return { python, script };
    }
  }

  return null;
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

  const previewImagePath = join(modelDir, "preview.png");
  return {
    splatPath,
    previewImagePath: (await isAccessible(previewImagePath)) ? previewImagePath : null
  };
}
