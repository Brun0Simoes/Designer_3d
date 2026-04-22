import { unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { captureSessionsDir, maxRetainedCaptureSessions } from "./config.js";
import { ensureDir, listDirectories, pathExists, readJsonFile, removeDirectory, writeJsonFile } from "./fs-utils.js";
import type { CaptureImage, CaptureSessionRecord, SceneType } from "./types.js";

const SESSION_FILE = "session.json";

function createId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const random = Math.random().toString(36).slice(2, 8);
  return `capture-${stamp}-${random}`;
}

function createImageId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export class CaptureSessionManager {
  private readonly sessions = new Map<string, CaptureSessionRecord>();

  async initialize(): Promise<void> {
    await ensureDir(captureSessionsDir);
    const directories = await listDirectories(captureSessionsDir);
    for (const directory of directories) {
      const session = await readJsonFile<CaptureSessionRecord | null>(join(directory, SESSION_FILE), null);
      if (session) {
        this.sessions.set(session.id, session);
      }
    }
    await this.cleanupRetention();
  }

  listSessions(): CaptureSessionRecord[] {
    return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getSession(sessionId: string): CaptureSessionRecord | null {
    return this.sessions.get(sessionId) ?? null;
  }

  async createSession(name: string, sceneType: SceneType): Promise<CaptureSessionRecord> {
    const id = createId();
    const inputDir = join(captureSessionsDir, id, "images");
    const session: CaptureSessionRecord = {
      id,
      name: name.trim() || `Captura ${new Date().toLocaleString("pt-BR")}`,
      sceneType,
      status: "draft",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      inputDir,
      images: [],
      generatedJobId: null
    };
    await ensureDir(inputDir);
    this.sessions.set(id, session);
    await this.persist(session);
    return session;
  }

  createImageFileName(session: CaptureSessionRecord, originalName: string): { storedName: string; relativePath: string } {
    const ext = basename(originalName).includes(".") ? originalName.slice(originalName.lastIndexOf(".")) : ".jpg";
    const storedName = `capture_${String(session.images.length + 1).padStart(4, "0")}${ext.toLowerCase()}`;
    return {
      storedName,
      relativePath: storedName
    };
  }

  async addImage(sessionId: string, originalName: string, storedName: string): Promise<CaptureSessionRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const image: CaptureImage = {
      id: createImageId(),
      originalName,
      storedName,
      relativePath: storedName,
      url: `/api/capture-sessions/${sessionId}/images/${encodeURIComponent(storedName)}`,
      createdAt: new Date().toISOString()
    };

    const next: CaptureSessionRecord = {
      ...session,
      updatedAt: new Date().toISOString(),
      images: [...session.images, image]
    };
    this.sessions.set(sessionId, next);
    await this.persist(next);
    return next;
  }

  async removeImage(sessionId: string, imageId: string): Promise<CaptureSessionRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const image = session.images.find((item) => item.id === imageId);
    if (!image) {
      return null;
    }

    const imagePath = join(session.inputDir, image.relativePath);
    if (await pathExists(imagePath)) {
      await unlink(imagePath);
    }

    const next: CaptureSessionRecord = {
      ...session,
      updatedAt: new Date().toISOString(),
      images: session.images.filter((item) => item.id !== imageId)
    };
    this.sessions.set(sessionId, next);
    await this.persist(next);
    return next;
  }

  async markProcessing(sessionId: string, generatedJobId: string): Promise<CaptureSessionRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const next: CaptureSessionRecord = {
      ...session,
      status: "processing",
      generatedJobId,
      updatedAt: new Date().toISOString()
    };
    this.sessions.set(sessionId, next);
    await this.persist(next);
    return next;
  }

  async markConverted(sessionId: string): Promise<CaptureSessionRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const next: CaptureSessionRecord = {
      ...session,
      status: "converted",
      updatedAt: new Date().toISOString()
    };
    this.sessions.set(sessionId, next);
    await this.persist(next);
    return next;
  }

  private async persist(session: CaptureSessionRecord): Promise<void> {
    await writeJsonFile(join(captureSessionsDir, session.id, SESSION_FILE), session);
    await this.cleanupRetention();
  }

  private async cleanupRetention(): Promise<void> {
    const removable = [...this.sessions.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .filter((session) => session.status !== "draft")
      .slice(maxRetainedCaptureSessions);

    for (const session of removable) {
      this.sessions.delete(session.id);
      await removeDirectory(join(captureSessionsDir, session.id));
    }
  }
}
