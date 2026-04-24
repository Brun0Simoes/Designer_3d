import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { createWebTextureAsset, WEB_TEXTURE_MAX_SIDE } from "../src/texture-web-optimizer.js";

test("createWebTextureAsset caps web diffuse textures and preserves original references in a web copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "designer3d-web-texture-"));
  try {
    const texturePath = join(root, "texture.png");
    const objPath = join(root, "scene.obj");
    const mtlPath = join(root, "scene.mtl");

    await sharp({
      create: {
        width: WEB_TEXTURE_MAX_SIDE + 900,
        height: 32,
        channels: 3,
        background: { r: 145, g: 118, b: 92 }
      }
    })
      .png()
      .toFile(texturePath);
    await writeFile(
      objPath,
      ["mtllib scene.mtl", "v 0 0 0", "v 1 0 0", "v 0 1 0", "usemtl interior_wall", "f 1 2 3"].join("\n"),
      "utf8"
    );
    await writeFile(mtlPath, "newmtl interior_wall\nmap_Kd texture.png\n", "utf8");

    const asset = await createWebTextureAsset(root, objPath, mtlPath);
    assert.ok(asset);
    assert.equal(asset.atlasStats.generatedAtlases, 1);
    assert.equal(asset.atlasStats.downscaledTextures, 1);
    assert.equal(asset.atlasStats.maxAtlasSide, WEB_TEXTURE_MAX_SIDE);

    const webObj = await readFile(asset.objPath, "utf8");
    const webMtl = await readFile(asset.mtlPath, "utf8");
    assert.match(webObj, /mtllib scene-web\.mtl/);
    assert.match(webMtl, /map_Kd web-textures\/web-texture\.(jpg|png)/);

    const webTextureFile = webMtl.match(/map_Kd (web-textures\/[^\n]+)/)?.[1];
    assert.ok(webTextureFile);
    const webTextureMetadata = await sharp(join(root, webTextureFile.replace(/\//g, "\\"))).metadata();
    assert.ok(Math.max(webTextureMetadata.width ?? 0, webTextureMetadata.height ?? 0) <= WEB_TEXTURE_MAX_SIDE);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createWebTextureAsset refuses to publish a web asset when the source material has no diffuse texture", async () => {
  const root = await mkdtemp(join(tmpdir(), "designer3d-web-texture-empty-"));
  try {
    const objPath = join(root, "scene.obj");
    const mtlPath = join(root, "scene.mtl");

    await writeFile(
      objPath,
      ["mtllib scene.mtl", "v 0 0 0", "v 1 0 0", "v 0 1 0", "usemtl interior_wall", "f 1 2 3"].join("\n"),
      "utf8"
    );
    await writeFile(mtlPath, "newmtl interior_wall\nKd 0.8 0.8 0.8\n", "utf8");

    const asset = await createWebTextureAsset(root, objPath, mtlPath);
    assert.equal(asset, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
