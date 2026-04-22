import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFaithfulMeshArtifact } from "../src/mesh-cleaner.js";

test("interior cleaner preserves broad room surfaces and neutralizes exterior texture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "designer3d-mesh-cleaner-"));
  const objPath = join(dir, "room.obj");
  const mtlPath = join(dir, "room.mtl");

  await writeFile(
    mtlPath,
    [
      "newmtl material_1001",
      "Ka 0.1 0.1 0.1",
      "Kd 0.6 0.6 0.6",
      "Ks 0 0 0",
      "illum 1",
      "map_Kd texture_1001.png"
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    objPath,
    [
      "mtllib room.mtl",
      "v -2 0 -2",
      "v 2 0 -2",
      "v 2 0 2",
      "v -2 0 2",
      "v -2 2 2",
      "v 2 2 2",
      "v -2 2 -2",
      "v 2 2 -2",
      "v 8 -4 8",
      "v 8.04 -4 8",
      "v 8 -3.96 8",
      "usemtl material_1001",
      "f 1 2 3",
      "f 1 3 4",
      "f 4 3 6",
      "f 4 6 5",
      "f 1 7 8",
      "f 1 8 2",
      "f 9 10 11"
    ].join("\n"),
    "utf8"
  );

  const result = await prepareFaithfulMeshArtifact(objPath, dir, "interior");
  const faithfulObj = await readFile(result.objPath, "utf8");
  const faithfulMtl = await readFile(join(dir, "room-faithful.mtl"), "utf8");

  assert.equal(result.keptFaces, 6);
  assert.equal(result.removedFaces, 1);
  assert.equal((faithfulObj.match(/^f /gm) ?? []).length, 6);
  assert.match(faithfulObj, /mtllib room-faithful\.mtl/);
  assert.match(faithfulObj, /usemtl exterior_shell/);
  assert.match(faithfulObj, /usemtl interior_material_1001/);
  assert.doesNotMatch(faithfulObj, /usemtl interior_fill_/);
  assert.match(faithfulMtl, /newmtl exterior_shell/);
  assert.match(faithfulMtl, /newmtl interior_material_1001/);
  assert.match(faithfulMtl, /newmtl interior_material_1001[\s\S]*Kd 0\.6 0\.6 0\.6[\s\S]*map_Kd texture_1001\.png/);
  assert.doesNotMatch(faithfulMtl, /newmtl interior_fill_/);
  assert.match(faithfulMtl, /map_Kd texture_1001\.png/);
});

test("interior cleaner preserves UV-fragmented textured interiors instead of cutting valid details", async () => {
  const dir = await mkdtemp(join(tmpdir(), "designer3d-mesh-cleaner-fragmented-"));
  const objPath = join(dir, "fragmented-room.obj");
  const mtlPath = join(dir, "fragmented-room.mtl");
  const faceCount = 1100;
  const lines = ["mtllib fragmented-room.mtl", "usemtl material_1001"];

  for (let index = 0; index < faceCount; index += 1) {
    const x = (index % 55) * 0.04;
    const z = Math.floor(index / 55) * 0.04;
    const base = index * 3 + 1;
    lines.push(`v ${x} 0 ${z}`);
    lines.push(`v ${x + 0.015} 0 ${z}`);
    lines.push(`v ${x} 0.015 ${z + 0.015}`);
    lines.push(`f ${base} ${base + 1} ${base + 2}`);
  }

  await writeFile(
    mtlPath,
    ["newmtl material_1001", "Kd 0.6 0.6 0.6", "map_Kd texture_1001.png"].join("\n"),
    "utf8"
  );
  await writeFile(objPath, lines.join("\n"), "utf8");

  const result = await prepareFaithfulMeshArtifact(objPath, dir, "interior");
  const faithfulObj = await readFile(result.objPath, "utf8");

  assert.equal(result.keptFaces, faceCount);
  assert.equal(result.removedFaces, 0);
  assert.equal((faithfulObj.match(/^f /gm) ?? []).length, faceCount);
});
