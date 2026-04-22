import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { analyzeInputPhotos } from "../src/photo-analysis.js";
import type { UploadImage } from "../src/types.js";

async function writeImage(path: string, color: string): Promise<void> {
  await sharp({
    create: {
      width: 1600,
      height: 1200,
      channels: 3,
      background: color
    }
  })
    .jpeg({ quality: 96 })
    .toFile(path);
}

test("analyzeInputPhotos scores duplicate and low-coverage inputs lower", async () => {
  const tempDir = await mkdtemp(join(os.tmpdir(), "designer3d-photo-"));
  try {
    const files: UploadImage[] = [];
    for (let index = 0; index < 6; index += 1) {
      const name = `upload_${String(index + 1).padStart(4, "0")}.jpg`;
      await writeImage(join(tempDir, name), index < 3 ? "#445566" : `#${(200 + index).toString(16)}8844`);
      files.push({
        originalName: name,
        storedName: name,
        relativePath: name
      });
    }

    const diagnostics = await analyzeInputPhotos(tempDir, files, "interior");
    assert.equal(diagnostics.summary.totalImages, 6);
    assert.equal(diagnostics.summary.normalizedImages, 0);
    assert.ok(diagnostics.summary.duplicateImages >= 3);
    assert.ok(diagnostics.summary.discardedImages >= 1);
    assert.ok(diagnostics.summary.coverageScore < 60);
    assert.ok(diagnostics.summary.overlapScore <= 100);
    assert.ok(diagnostics.issues.some((issue) => issue.code === "minimum-images"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
