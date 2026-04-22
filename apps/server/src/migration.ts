import { rename } from "node:fs/promises";
import { join } from "node:path";
import { captureSessionsDir, jobsDir, legacyRuntimeDir, settingsFile } from "./config.js";
import { pathExists } from "./fs-utils.js";

async function moveIfNeeded(source: string, destination: string): Promise<void> {
  if (!(await pathExists(source)) || (await pathExists(destination))) {
    return;
  }

  await rename(source, destination);
}

export async function migrateLegacyRuntimeLayout(): Promise<void> {
  if (!(await pathExists(legacyRuntimeDir))) {
    return;
  }

  await moveIfNeeded(join(legacyRuntimeDir, "jobs"), jobsDir);
  await moveIfNeeded(join(legacyRuntimeDir, "capture-sessions"), captureSessionsDir);
  await moveIfNeeded(join(legacyRuntimeDir, "settings.json"), settingsFile);
}
