import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { collectMtlTexturePaths, enhanceTextureSharpness } from "../src/texture-sharpness.js";

test("collectMtlTexturePaths resolves diffuse maps inside the model folder", () => {
  const modelDir = "E:/model";
  const mtlPath = "E:/model/materials/scene.mtl";
  const paths = collectMtlTexturePaths(
    modelDir,
    mtlPath,
    [
      "newmtl material_0",
      "map_Kd ../texture.png",
      "map_Kd E:/outside/texture.png",
      "map_bump normal.png"
    ].join("\n")
  );

  assert.deepEqual(paths.map((path) => path.replace(/\\/g, "/")), ["E:/model/texture.png"]);
});

test("enhanceTextureSharpness processes interior diffuse texture maps", async () => {
  const root = await mkdtemp(join(tmpdir(), "designer3d-texture-"));
  try {
    const texturePath = join(root, "texture.png");
    const mtlPath = join(root, "scene.mtl");
    await sharp({
      create: {
        width: 640,
        height: 640,
        channels: 3,
        background: { r: 120, g: 100, b: 90 }
      }
    })
      .png()
      .toFile(texturePath);
    await writeFile(mtlPath, "newmtl material_0\nmap_Kd texture.png\n", "utf8");

    const result = await enhanceTextureSharpness(root, "interior");
    assert.equal(result.processedTextures, 1);
    assert.equal(result.errors.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
