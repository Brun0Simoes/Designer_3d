import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { appPort, localUrl, scratchRoot, workspaceRoot } from "./config.js";
import { getGaussianSplatReadiness } from "./gaussian-splat.js";
import { resolveMeshroomExecutable } from "./meshroom.js";
import { getRouteInfo, getTailscaleInfo } from "./tailscale.js";
import type { AppSettings, SystemStatus } from "./types.js";

const execFileAsync = promisify(execFile);

async function getGpuInfo(): Promise<SystemStatus["gpu"]> {
  try {
    const result = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { timeout: 5000 }
    );
    const firstLine = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (!firstLine) {
      throw new Error("No GPU data");
    }
    const [name, memoryRaw] = firstLine.split(",").map((value) => value.trim());
    return {
      name: name ?? null,
      memoryGb: memoryRaw ? Math.round((Number(memoryRaw) / 1024) * 10) / 10 : null,
      detail: memoryRaw ? `${name} com ${Math.round((Number(memoryRaw) / 1024) * 10) / 10} GB` : name
    };
  } catch {
    return {
      name: null,
      memoryGb: null,
      detail: "GPU NVIDIA nao detectada via nvidia-smi."
    };
  }
}

async function getFreeDiskGb(): Promise<number | null> {
  try {
    const target = scratchRoot !== workspaceRoot ? scratchRoot : workspaceRoot;
    const drive = target.slice(0, 1);
    const result = await execFileAsync(
      "powershell",
      ["-NoProfile", "-Command", `Get-PSDrive -Name ${drive} | Select-Object -ExpandProperty Free`],
      { timeout: 5000 }
    );
    const bytes = Number(result.stdout.trim());
    if (!Number.isFinite(bytes)) {
      return null;
    }
    return Math.round((bytes / 1024 / 1024 / 1024) * 10) / 10;
  } catch {
    return null;
  }
}

export async function getSystemStatus(settings: AppSettings): Promise<SystemStatus> {
  const [gpu, freeDiskGb, tailscale, routes, resolvedExecutable, faithfulReadiness] = await Promise.all([
    getGpuInfo(),
    getFreeDiskGb(),
    getTailscaleInfo(),
    getRouteInfo(),
    resolveMeshroomExecutable(settings.meshroomExecutable),
    getGaussianSplatReadiness()
  ]);

  return {
    app: {
      port: appPort,
      localUrl
    },
    host: {
      os: os.platform(),
      release: os.release(),
      arch: os.arch(),
      hostname: os.hostname(),
      cpuModel: os.cpus()[0]?.model ?? "Desconhecido",
      logicalCores: os.cpus().length,
      totalMemoryGb: Math.round((os.totalmem() / 1024 / 1024 / 1024) * 10) / 10,
      freeMemoryGb: Math.round((os.freemem() / 1024 / 1024 / 1024) * 10) / 10,
      freeDiskGb
    },
    gpu,
    meshroom: {
      configuredPath: settings.meshroomExecutable,
      resolvedExecutable,
      available: Boolean(resolvedExecutable),
      detail: resolvedExecutable
        ? `Meshroom pronto em ${resolvedExecutable}.`
        : "Meshroom nao encontrado automaticamente na raiz do projeto ou nos caminhos padrao."
    },
    faithfulBackend: {
      python: faithfulReadiness.python,
      trainScript: faithfulReadiness.trainScript,
      viewerBinary: faithfulReadiness.viewerBinary,
      available: faithfulReadiness.ready,
      detail: faithfulReadiness.detail
    },
    tailscale,
    routes
  };
}
