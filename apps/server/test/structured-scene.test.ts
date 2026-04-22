import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildStructuredSceneFromObj } from "../src/structured-scene.js";

function createDenseRoomObj(): string {
  const lines: string[] = [];
  const vertexIndex = (x: number, y: number, z: number) => {
    lines.push(`v ${x} ${y} ${z}`);
  };

  for (let x = 0; x <= 10; x += 1) {
    for (let z = 0; z <= 10; z += 1) {
      vertexIndex(x * 0.4, 0, z * 0.4);
      vertexIndex(x * 0.4, 2.8, z * 0.4);
    }
  }

  lines.push("f 1 3 23");
  lines.push("f 1 23 21");
  lines.push("f 2 22 24");
  lines.push("f 2 24 4");
  lines.push("f 1 2 4");
  lines.push("f 1 4 3");
  lines.push("f 21 23 24");
  lines.push("f 21 24 22");
  return lines.join("\n");
}

test("buildStructuredSceneFromObj returns structured scene v2 for interior meshes", async () => {
  const tempDir = await mkdtemp(join(os.tmpdir(), "designer3d-structured-"));
  try {
    const objPath = join(tempDir, "room.obj");
    await writeFile(objPath, createDenseRoomObj(), "utf8");

    const scene = await buildStructuredSceneFromObj(objPath, "interior");
    assert.ok(scene);
    assert.equal(scene?.version, 2);
    assert.equal(scene?.kind, "structured-scene");
    assert.ok(scene?.nodes.some((node) => node.type === "floor"));
    assert.ok(scene?.referenceFrame.confidence > 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
