import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMeshroomCameraPoseSet } from "../src/meshroom-camera-poses.js";

test("parseMeshroomCameraPoseSet reads views and camera centers from cameras.sfm", async () => {
  const dir = await mkdtemp(join(tmpdir(), "designer3d-cameras-sfm-"));
  const sfmPath = join(dir, "cameras.sfm");
  await writeFile(
    sfmPath,
    JSON.stringify({
      views: [
        {
          viewId: "10",
          poseId: "10",
          path: "E:/Designer_3d/jobs/example/dense-inputs/upload_0010.jpg"
        },
        {
          viewId: "11",
          poseId: "11",
          path: "E:/Designer_3d/jobs/example/dense-inputs/upload_0011.jpg"
        },
        {
          viewId: "12",
          poseId: "12",
          path: "E:/Designer_3d/jobs/example/dense-inputs/upload_0012.jpg"
        }
      ],
      poses: [
        {
          poseId: "10",
          pose: { transform: { center: ["0", "1", "2"], rotation: ["1", "0", "0", "0", "1", "0", "0", "0", "1"] } }
        },
        {
          poseId: "11",
          pose: { transform: { center: ["2", "3", "4"], rotation: ["1", "0", "0", "0", "1", "0", "0", "0", "1"] } }
        },
        {
          poseId: "12",
          pose: { transform: { center: ["-1", "0.5", "1"], rotation: ["1", "0", "0", "0", "1", "0", "0", "0", "1"] } }
        }
      ]
    }),
    "utf8"
  );

  const parsed = await parseMeshroomCameraPoseSet(sfmPath);

  assert.ok(parsed);
  assert.equal(parsed.cameras.length, 3);
  assert.equal(parsed.cameras[0]?.imageName, "upload_0010.jpg");
  assert.deepEqual(parsed.bounds.min, { x: -1, y: 0.5, z: 1 });
  assert.deepEqual(parsed.bounds.max, { x: 2, y: 3, z: 4 });
});
