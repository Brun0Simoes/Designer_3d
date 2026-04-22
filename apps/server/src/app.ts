import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { lookup as lookupMime } from "mime-types";
import { z } from "zod";
import { appPort, jobsDir, localUrl, webDistDir } from "./config.js";
import { cloneFile, copyStreamToFile, ensureDir, pathExists, safeJoin } from "./fs-utils.js";
import { CaptureSessionManager } from "./capture-session-manager.js";
import { generateJobId, JobManager } from "./job-manager.js";
import { isSupportedImageFile, meshroomPresets, resolveMeshroomExecutable } from "./meshroom.js";
import { migrateLegacyRuntimeLayout } from "./migration.js";
import { SettingsStore } from "./settings-store.js";
import { getRouteInfo } from "./tailscale.js";
import { getSystemStatus } from "./system-status.js";
import type { SceneType, UploadImage } from "./types.js";

export interface AppServices {
  app: FastifyInstance;
  settingsStore: SettingsStore;
  jobManager: JobManager;
  captureSessionManager: CaptureSessionManager;
}

export async function buildApp(): Promise<AppServices> {
  const app = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024 * 1024
  });

  const settingsStore = new SettingsStore();
  const jobManager = new JobManager(settingsStore);
  const captureSessionManager = new CaptureSessionManager();

  await migrateLegacyRuntimeLayout();
  await ensureDir(jobsDir);
  await jobManager.initialize();
  await captureSessionManager.initialize();

  await app.register(multipart, {
    limits: {
      files: 500,
      fileSize: 1024 * 1024 * 1024
    }
  });

  const webAssetsDir = join(webDistDir, "assets");
  const webMediaDir = join(webDistDir, "media");

  app.get("/health", async () => ({ ok: true }));

  app.get("/api/system/status", async () => {
    const settings = await settingsStore.read();
    return getSystemStatus(settings);
  });

  app.get("/api/settings/routes", async () => {
    return {
      localUrl,
      routes: await getRouteInfo()
    };
  });

  app.get("/api/presets", async () => {
    return {
      presets: Object.values(meshroomPresets)
    };
  });

  app.get("/api/capture-sessions", async () => {
    return {
      sessions: captureSessionManager.listSessions()
    };
  });

  app.post("/api/capture-sessions", async (request) => {
    const body = z
      .object({
        name: z.string().optional().default(""),
        sceneType: z.enum(["object", "interior", "exterior"])
      })
      .parse(request.body);

    return captureSessionManager.createSession(body.name, body.sceneType);
  });

  app.get("/api/capture-sessions/:id", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const session = captureSessionManager.getSession(params.id);
    if (!session) {
      return reply.code(404).send({ error: "Sessao de captura nao encontrada." });
    }
    return session;
  });

  app.post("/api/settings/engine", async (request, reply) => {
    const body = z.object({ meshroomExecutable: z.string().trim().min(1) }).parse(request.body);
    const resolved = await resolveMeshroomExecutable(body.meshroomExecutable);

    if (!resolved) {
      return reply.code(400).send({
        error: "Nao foi possivel localizar o meshroom_batch.exe no caminho informado."
      });
    }

    const settings = await settingsStore.update({
      meshroomExecutable: resolved
    });

    return {
      settings,
      resolvedExecutable: resolved
    };
  });

  app.get("/api/jobs", async () => {
    return {
      jobs: jobManager.listJobs()
    };
  });

  app.get("/api/jobs/:id", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const job = jobManager.getJob(params.id);
    if (!job) {
      return reply.code(404).send({ error: "Job nao encontrado." });
    }
    return job;
  });

  app.get("/api/jobs/:id/events", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const job = jobManager.getJob(params.id);
    if (!job) {
      return reply.code(404).send({ error: "Job nao encontrado." });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    reply.raw.write("\n");

    const unsubscribe = jobManager.subscribe(params.id, (event) => {
      reply.raw.write("event: job\n");
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    const keepAlive = setInterval(() => {
      reply.raw.write(":keepalive\n\n");
    }, 15000);

    request.raw.on("close", () => {
      clearInterval(keepAlive);
      unsubscribe();
      reply.raw.end();
    });
  });

  app.post("/api/jobs/:id/cancel", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const job = await jobManager.cancelJob(params.id);
    if (!job) {
      return reply.code(404).send({ error: "Job nao encontrado." });
    }
    return job;
  });

  app.get("/api/jobs/:id/model", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const job = jobManager.getJob(params.id);
    if (!job) {
      return reply.code(404).send({ error: "Job nao encontrado." });
    }
    if (!job.manifest) {
      return reply.code(404).send({ error: "Modelo ainda nao disponivel." });
    }
    return job.manifest;
  });

  app.get("/api/jobs/:id/download/original", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const job = jobManager.getJob(params.id);
    if (!job?.zipPath || !(await pathExists(job.zipPath))) {
      return reply.code(404).send({ error: "Arquivo ZIP nao encontrado." });
    }

    reply.header("Content-Type", "application/zip");
    reply.header("Content-Disposition", `attachment; filename="${job.id}.zip"`);
    return reply.send(createReadStream(job.zipPath));
  });

  app.get("/api/jobs/:id/artifacts/*", async (request, reply) => {
    const params = z.object({ id: z.string(), "*": z.string() }).parse(request.params);
    const job = jobManager.getJob(params.id);
    if (!job) {
      return reply.code(404).send({ error: "Job nao encontrado." });
    }

    const target = safeJoin(job.artifactsDir, params["*"]);
    if (!target || !(await pathExists(target))) {
      return reply.code(404).send({ error: "Artefato nao encontrado." });
    }

    const mimeType = lookupMime(target);
    if (mimeType) {
      reply.header("Content-Type", mimeType);
    }

    return reply.send(createReadStream(target));
  });

  app.post("/api/jobs", async (request, reply) => {
    const jobId = generateJobId();
    const inputDir = join(jobsDir, jobId, "inputs");
    await ensureDir(inputDir);

    let name = "";
    let sceneType: SceneType = "object";
    const uploadImages: UploadImage[] = [];

    for await (const part of request.parts()) {
      if (part.type === "field") {
        if (part.fieldname === "name") {
          name = String(part.value ?? "");
        }
        if (part.fieldname === "sceneType") {
          const parsed = z.enum(["object", "interior", "exterior"]).safeParse(part.value);
          if (parsed.success) {
            sceneType = parsed.data;
          }
        }
        continue;
      }

      if (!isSupportedImageFile(part.filename)) {
        continue;
      }

      const extension = extname(part.filename || "").toLowerCase() || ".jpg";
      const storedName = `upload_${String(uploadImages.length + 1).padStart(4, "0")}${extension}`;
      const destination = join(inputDir, storedName);
      await copyStreamToFile(part.file, destination);
      uploadImages.push({
        originalName: part.filename,
        storedName,
        relativePath: storedName
      });
    }

    if (!uploadImages.length) {
      return reply.code(400).send({
        error: "Envie fotos JPG ou PNG para iniciar a reconstrucao."
      });
    }

    const job = await jobManager.createJob(jobId, name, sceneType, uploadImages);
    return reply.code(201).send(job);
  });

  app.post("/api/capture-sessions/:id/images", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const session = captureSessionManager.getSession(params.id);
    if (!session) {
      return reply.code(404).send({ error: "Sessao de captura nao encontrada." });
    }
    if (session.status !== "draft") {
      return reply.code(400).send({ error: "Esta sessao nao aceita mais novas fotos." });
    }

    let updatedSession = session;
    let uploadedCount = 0;

    for await (const part of request.parts()) {
      if (part.type !== "file") {
        continue;
      }

      if (!isSupportedImageFile(part.filename)) {
        continue;
      }

      const naming = captureSessionManager.createImageFileName(updatedSession, part.filename);
      const destination = join(updatedSession.inputDir, naming.relativePath);
      await copyStreamToFile(part.file, destination);
      const next = await captureSessionManager.addImage(params.id, part.filename, naming.storedName);
      if (next) {
        updatedSession = next;
        uploadedCount += 1;
      }
    }

    if (!uploadedCount) {
      return reply.code(400).send({ error: "Nenhuma imagem valida foi enviada para a sessao." });
    }

    return updatedSession;
  });

  app.delete("/api/capture-sessions/:id/images/:imageId", async (request, reply) => {
    const params = z.object({ id: z.string(), imageId: z.string() }).parse(request.params);
    const session = await captureSessionManager.removeImage(params.id, params.imageId);
    if (!session) {
      return reply.code(404).send({ error: "Imagem da sessao nao encontrada." });
    }
    return session;
  });

  app.post("/api/capture-sessions/:id/generate", async (request, reply) => {
    const params = z.object({ id: z.string() }).parse(request.params);
    const body = z
      .object({
        name: z.string().optional(),
        sceneType: z.enum(["object", "interior", "exterior"]).optional()
      })
      .parse(request.body ?? {});
    const session = captureSessionManager.getSession(params.id);
    if (!session) {
      return reply.code(404).send({ error: "Sessao de captura nao encontrada." });
    }
    if (session.status !== "draft") {
      return reply.code(400).send({ error: "Esta sessao ja foi enviada para processamento." });
    }
    if (session.images.length < 8) {
      return reply.code(400).send({ error: "Capture ao menos 8 fotos antes de gerar o modelo 3D." });
    }

    const jobId = generateJobId();
    const inputDir = join(jobsDir, jobId, "inputs");
    await ensureDir(inputDir);

    const uploadImages: UploadImage[] = [];
    for (const image of session.images) {
      const source = join(session.inputDir, image.relativePath);
      const destination = join(inputDir, image.relativePath);
      await cloneFile(source, destination);
      uploadImages.push({
        originalName: image.originalName,
        storedName: image.storedName,
        relativePath: image.relativePath
      });
    }

    await captureSessionManager.markProcessing(session.id, jobId);
    const job = await jobManager.createJob(
      jobId,
      body.name ?? session.name,
      body.sceneType ?? session.sceneType,
      uploadImages
    );
    await captureSessionManager.markConverted(session.id);
    return reply.code(201).send(job);
  });

  app.get("/api/capture-sessions/:id/images/:fileName", async (request, reply) => {
    const params = z.object({ id: z.string(), fileName: z.string() }).parse(request.params);
    const session = captureSessionManager.getSession(params.id);
    if (!session) {
      return reply.code(404).send({ error: "Sessao de captura nao encontrada." });
    }

    const target = safeJoin(session.inputDir, params.fileName);
    if (!target || !(await pathExists(target))) {
      return reply.code(404).send({ error: "Imagem nao encontrada." });
    }

    const mimeType = lookupMime(target);
    if (mimeType) {
      reply.header("Content-Type", mimeType);
    }
    return reply.send(createReadStream(target));
  });

  app.get("/assets/*", async (request, reply) => {
    const params = z.object({ "*": z.string() }).parse(request.params);
    const target = safeJoin(webAssetsDir, params["*"]);
    if (!target || !(await pathExists(target))) {
      return reply.code(404).send({ error: "Asset nao encontrado." });
    }

    const mimeType = lookupMime(target);
    if (mimeType) {
      reply.header("Content-Type", mimeType);
    }
    return reply.send(createReadStream(target));
  });

  app.get("/media/*", async (request, reply) => {
    const params = z.object({ "*": z.string() }).parse(request.params);
    const target = safeJoin(webMediaDir, params["*"]);
    if (!target || !(await pathExists(target))) {
      return reply.code(404).send({ error: "Midia nao encontrada." });
    }

    const mimeType = lookupMime(target);
    if (mimeType) {
      reply.header("Content-Type", mimeType);
    }
    return reply.send(createReadStream(target));
  });

  app.get("/*", async (_request, reply) => {
    const indexPath = join(webDistDir, "index.html");
    if (!(await pathExists(indexPath))) {
      reply.type("text/html");
      return `
        <html>
          <body style="font-family: Segoe UI Variable, Segoe UI, sans-serif; padding: 32px;">
            <h1>Designer 3D Local</h1>
            <p>Frontend ainda nao compilado.</p>
            <p>Execute <code>npm install</code> e depois <code>npm run build</code> na raiz do projeto.</p>
          </body>
        </html>
      `;
    }

    reply.type("text/html");
    return readFile(indexPath, "utf8");
  });

  return {
    app,
    settingsStore,
    jobManager,
    captureSessionManager
  };
}

export async function startServer(): Promise<AppServices> {
  const services = await buildApp();
  await services.app.listen({
    host: "127.0.0.1",
    port: appPort
  });
  return services;
}
