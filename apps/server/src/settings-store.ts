import { settingsFile } from "./config.js";
import { readJsonFile, writeJsonFile } from "./fs-utils.js";
import type { AppSettings } from "./types.js";

const defaultSettings: AppSettings = {
  meshroomExecutable: null,
  updatedAt: new Date(0).toISOString()
};

export class SettingsStore {
  async read(): Promise<AppSettings> {
    return readJsonFile<AppSettings>(settingsFile, defaultSettings);
  }

  async update(patch: Partial<AppSettings>): Promise<AppSettings> {
    const current = await this.read();
    const next: AppSettings = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    await writeJsonFile(settingsFile, next);
    return next;
  }
}
