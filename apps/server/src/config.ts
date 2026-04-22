import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));

export const workspaceRoot = resolve(process.env.DESIGNER3D_WORKSPACE_ROOT ?? resolve(currentDir, "../../.."));
export const dataRoot = resolve(process.env.DESIGNER3D_DATA_ROOT ?? workspaceRoot);
export const legacyRuntimeDir = resolve(dataRoot, "runtime");
export const jobsDir = resolve(dataRoot, "jobs");
export const captureSessionsDir = resolve(dataRoot, "capture-sessions");
export const settingsFile = resolve(dataRoot, "settings.json");
export const webDistDir = resolve(workspaceRoot, "apps/web/dist");
export const appPort = Number(process.env.PORT ?? 8000);
export const localUrl = `http://127.0.0.1:${appPort}`;
export const maxRetainedJobs = Number(process.env.DESIGNER3D_MAX_JOBS ?? 24);
export const maxRetainedCaptureSessions = Number(process.env.DESIGNER3D_MAX_CAPTURE_SESSIONS ?? 12);
