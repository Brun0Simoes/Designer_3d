import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";

const sharedDataRoot = join(os.tmpdir(), "designer3d-app-tests-shared");
process.env.DESIGNER3D_DATA_ROOT = sharedDataRoot;
process.env.PORT = "8125";

test("buildApp exposes health, presets and job creation routes", async () => {
  await rm(sharedDataRoot, { recursive: true, force: true });
  const { buildApp } = await import("../src/app.js");
  const services = await buildApp();

  try {
    const health = await services.app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200);

    const presets = await services.app.inject({ method: "GET", url: "/api/presets" });
    assert.equal(presets.statusCode, 200);

    const imageBuffer = await sharp({
      create: {
        width: 1200,
        height: 900,
        channels: 3,
        background: "#557799"
      }
    })
      .jpeg({ quality: 96 })
      .toBuffer();

    const boundary = "designer3d-boundary";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nTeste\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="sceneType"\r\n\r\ninterior\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="image.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      imageBuffer,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);

    const created = await services.app.inject({
      method: "POST",
      url: "/api/jobs",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      payload: body
    });

    assert.equal(created.statusCode, 201);
    const job = created.json();
    assert.equal(job.name, "Teste");

    const fetched = await services.app.inject({ method: "GET", url: `/api/jobs/${job.id}` });
    assert.equal(fetched.statusCode, 200);
  } finally {
    await services.app.close();
  }
});

test("job manager marks interrupted jobs as failed after restart", async () => {
  const { jobsDir } = await import("../src/config.js");
  const { SettingsStore } = await import("../src/settings-store.js");
  const { JobManager } = await import("../src/job-manager.js");

  const jobId = "fixture-recovery";
  const jobDir = join(jobsDir, jobId);
  await mkdir(jobDir, { recursive: true });
  await writeFile(
    join(jobDir, "job.json"),
    JSON.stringify(
      {
        id: jobId,
        name: "Recuperacao",
        sceneType: "interior",
        status: "running",
        currentStage: "Processando",
        progress: { percent: 40, completedSteps: 4, totalSteps: 12, activeStep: 5 },
        imageCount: 10,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        logs: [],
        inputDir: join(jobDir, "inputs"),
        workspaceDir: join(jobDir, "workspace"),
        artifactsDir: join(jobDir, "artifacts"),
        uploadImages: [],
        diagnostics: null,
        manifest: null,
        zipPath: null
      },
      null,
      2
    ),
    "utf8"
  );

  const manager = new JobManager(new SettingsStore());
  try {
    await manager.initialize();
    const recovered = manager.getJob(jobId);
    assert.equal(recovered?.status, "failed");
    assert.match(recovered?.error ?? "", /reiniciado/i);
  } finally {
    await rm(sharedDataRoot, { recursive: true, force: true });
  }
});
