import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import { dataRoot, scratchRoot, workspaceRoot } from "./config.js";
import type { HardwareDowngrade, ResourceBudget } from "./types.js";

const execFileAsync = promisify(execFile);
const BYTES_PER_GB = 1024 ** 3;

function roundGb(value: number): number {
  return Math.round(value * 100) / 100;
}

async function readDiskFreeGb(targetPath: string): Promise<number | null> {
  try {
    const stats = await statfs(targetPath);
    return roundGb((stats.bavail * stats.bsize) / BYTES_PER_GB);
  } catch {
    return null;
  }
}

async function readNvidiaSmi(): Promise<{
  name: string | null;
  totalVramGb: number | null;
  freeVramGb: number | null;
}> {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 6000 }
    );
    const firstLine = stdout.toString().trim().split(/\r?\n/)[0] ?? "";
    const [nameRaw, totalRaw, freeRaw] = firstLine.split(",").map((value) => value.trim());
    const totalMb = Number(totalRaw);
    const freeMb = Number(freeRaw);
    return {
      name: nameRaw || null,
      totalVramGb: Number.isFinite(totalMb) ? roundGb(totalMb / 1024) : null,
      freeVramGb: Number.isFinite(freeMb) ? roundGb(freeMb / 1024) : null
    };
  } catch {
    return {
      name: null,
      totalVramGb: null,
      freeVramGb: null
    };
  }
}

export async function buildMaxNightResourceBudget(): Promise<ResourceBudget> {
  const logicalThreads = Math.max(1, os.cpus().length);
  const totalRamGb = roundGb(os.totalmem() / BYTES_PER_GB);
  const freeRamGb = roundGb(os.freemem() / BYTES_PER_GB);
  const gpu = await readNvidiaSmi();
  const processingDiskFreeGb = await readDiskFreeGb(scratchRoot);
  const artifactDiskFreeGb = await readDiskFreeGb(dataRoot);
  const usingExternalScratch = scratchRoot !== workspaceRoot;
  const diskFreeGb = usingExternalScratch ? processingDiskFreeGb : artifactDiskFreeGb;
  const cpuThreads = Math.max(1, Math.min(14, logicalThreads - 2 > 0 ? logicalThreads - 2 : logicalThreads));
  const ramCapGb = Math.min(24, Math.max(8, Math.floor(totalRamGb * 0.72)));
  const vramCapGb = gpu.totalVramGb === null ? null : Math.min(6.2, Math.max(3.5, roundGb(gpu.totalVramGb * 0.78)));
  const freeVram = gpu.freeVramGb ?? gpu.totalVramGb ?? 0;
  const pressureOnVram = vramCapGb !== null && freeVram < 3.2;
  const pressureOnRam = freeRamGb < 10;
  const diskReserveGb = usingExternalScratch ? 15 : 30;

  return {
    mode: "maximo-noturno",
    logicalThreads,
    cpuThreads,
    totalRamGb,
    freeRamGb,
    ramCapGb,
    gpuName: gpu.name,
    totalVramGb: gpu.totalVramGb,
    freeVramGb: gpu.freeVramGb,
    vramCapGb,
    diskFreeGb,
    diskReserveGb,
    colmapMaxImageSize: 2000,
    colmapFallbackMaxImageSizes: [2000, 1800, 1600],
    meshroomDepthMapDownscale: pressureOnVram ? 2 : 1,
    meshroomDepthMapMaxTCams: pressureOnVram ? 8 : 10,
    meshingScale: pressureOnRam ? 0.72 : 1
  };
}

export function ensureBudgetHasDiskHeadroom(budget: ResourceBudget): void {
  if (budget.diskFreeGb !== null && budget.diskFreeGb < budget.diskReserveGb) {
    throw new Error(
      `Espaco em disco insuficiente para processamento noturno (${budget.diskFreeGb} GB livres; minimo ${budget.diskReserveGb} GB).`
    );
  }
}

export function createHardwareDowngrade(
  stage: HardwareDowngrade["stage"],
  from: string,
  to: string,
  reason: string
): HardwareDowngrade {
  return {
    stage,
    from,
    to,
    reason,
    at: new Date().toISOString()
  };
}
