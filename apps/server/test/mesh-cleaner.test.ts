import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFaithfulMeshArtifact } from "../src/mesh-cleaner.js";
import type { MeshroomCameraPoseSet } from "../src/meshroom-camera-poses.js";

function rotationWithForward([x, y, z]: [number, number, number]): number[] {
  return [1, 0, x, 0, 1, y, 0, 0, z];
}

function cameraPoseSet(centers: Array<[number, number, number]>, forwards?: Array<[number, number, number]>): MeshroomCameraPoseSet {
  const cameras = centers.map(([x, y, z], index) => ({
    poseId: String(index + 1),
    viewId: String(index + 1),
    imagePath: `upload_${String(index + 1).padStart(4, "0")}.jpg`,
    imageName: `upload_${String(index + 1).padStart(4, "0")}.jpg`,
    center: { x, y, z },
    rotation: rotationWithForward(forwards?.[index] ?? [0, 0, 1])
  }));
  return {
    sourcePath: "fixture/cameras.sfm",
    cameras,
    bounds: cameras.reduce(
      (bounds, camera) => ({
        min: {
          x: Math.min(bounds.min.x, camera.center.x),
          y: Math.min(bounds.min.y, camera.center.y),
          z: Math.min(bounds.min.z, camera.center.z)
        },
        max: {
          x: Math.max(bounds.max.x, camera.center.x),
          y: Math.max(bounds.max.y, camera.center.y),
          z: Math.max(bounds.max.z, camera.center.z)
        }
      }),
      {
        min: { x: Number.POSITIVE_INFINITY, y: Number.POSITIVE_INFINITY, z: Number.POSITIVE_INFINITY },
        max: { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY, z: Number.NEGATIVE_INFINITY }
      }
    )
  };
}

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
      "v 7 -1 -2",
      "v 7 3 -2",
      "v 7 3 2",
      "v 7 -1 2",
      "usemtl material_1001",
      "f 1 2 3",
      "f 1 3 4",
      "f 4 3 6",
      "f 4 6 5",
      "f 1 7 8",
      "f 1 8 2",
      "f 9 10 11",
      "f 12 13 14",
      "f 12 14 15"
    ].join("\n"),
    "utf8"
  );

  const result = await prepareFaithfulMeshArtifact(objPath, dir, "interior", {
    cameraPoses: cameraPoseSet([
      [-1.4, 1, -1.4],
      [1.4, 1, -1.4],
      [1.4, 1, 1.4],
      [-1.4, 1, 1.4]
    ])
  });
  const faithfulObj = await readFile(result.objPath, "utf8");
  const faithfulMtl = await readFile(join(dir, "room-faithful.mtl"), "utf8");

  assert.equal(result.keptFaces, 6);
  assert.equal(result.removedFaces, 1);
  assert.equal((faithfulObj.match(/^f /gm) ?? []).length, 6);
  assert.equal(result.interiorVolumeStats?.source, "meshroom-cameras");
  assert.equal(result.interiorVolumeStats?.exteriorShellFaces, 2);
  assert.match(faithfulObj, /mtllib room-faithful\.mtl/);
  assert.doesNotMatch(faithfulObj, /usemtl exterior_shell/);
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
  assert.equal(result.interiorVolumeStats?.source, "fallback");
  assert.equal(result.interiorVolumeStats?.ambiguousInteriorFaces, faceCount);
  assert.equal((faithfulObj.match(/^f /gm) ?? []).length, faceCount);
});

test("interior cleaner keeps camera-visible internal walls even near the camera volume boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "designer3d-mesh-cleaner-camera-visible-"));
  const objPath = join(dir, "wall.obj");
  const mtlPath = join(dir, "wall.mtl");

  await writeFile(mtlPath, ["newmtl material_1001", "Kd 0.5 0.5 0.5", "map_Kd wall.png"].join("\n"), "utf8");
  await writeFile(
    objPath,
    [
      "mtllib wall.mtl",
      "v 2 0 -1",
      "v 2 0 1",
      "v 2 2 -1",
      "v 2 2 1",
      "usemtl material_1001",
      "f 1 2 3",
      "f 2 4 3"
    ].join("\n"),
    "utf8"
  );

  const result = await prepareFaithfulMeshArtifact(objPath, dir, "interior", {
    cameraPoses: cameraPoseSet(
      [
        [0, 1, -0.4],
        [0, 1, 0],
        [0, 1, 0.4]
      ],
      [
        [1, 0, 0],
        [1, 0, 0],
        [1, 0, 0]
      ]
    )
  });
  const faithfulObj = await readFile(result.objPath, "utf8");

  assert.equal(result.removedFaces, 0);
  assert.equal(result.interiorVolumeStats?.cameraVisibleInteriorFaces, 2);
  assert.equal(result.interiorVolumeStats?.exteriorShellFaces, 0);
  assert.doesNotMatch(faithfulObj, /usemtl exterior_shell/);
  assert.match(faithfulObj, /usemtl interior_material_1001/);
});

test("interior cleaner orients interior face winding toward Meshroom camera volume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "designer3d-mesh-cleaner-winding-"));
  const objPath = join(dir, "single-wall.obj");
  const mtlPath = join(dir, "single-wall.mtl");

  await writeFile(mtlPath, ["newmtl material_1001", "Kd 0.5 0.5 0.5", "map_Kd wall.png"].join("\n"), "utf8");
  await writeFile(
    objPath,
    [
      "mtllib single-wall.mtl",
      "v 0 0 0",
      "v 1 0 0",
      "v 0 1 0",
      "usemtl material_1001",
      "f 1 2 3"
    ].join("\n"),
    "utf8"
  );

  const result = await prepareFaithfulMeshArtifact(objPath, dir, "interior", {
    cameraPoses: cameraPoseSet([[0.33, 0.33, -0.05]])
  });
  const faithfulObj = await readFile(result.objPath, "utf8");

  assert.equal(result.removedFaces, 0);
  assert.equal(
    (result.interiorVolumeStats?.volumeInteriorFaces ?? 0) + (result.interiorVolumeStats?.ambiguousInteriorFaces ?? 0),
    1
  );
  assert.match(faithfulObj, /^f 3 2 1$/m);
});
