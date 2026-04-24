import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { evaluateArtifactCandidates } from "../src/artifact-candidate-evaluator.js";
import { createWebTextureAsset } from "../src/texture-web-optimizer.js";

async function writeTexturedMesh(root: string, baseName: string, textureName: string): Promise<{
  objPath: string;
  mtlPath: string;
}> {
  const texturePath = join(root, textureName);
  const objPath = join(root, `${baseName}.obj`);
  const mtlPath = join(root, `${baseName}.mtl`);
  await sharp({
    create: {
      width: 256,
      height: 256,
      channels: 3,
      background: { r: 110, g: 96, b: 84 }
    }
  })
    .png()
    .toFile(texturePath);
  await writeFile(
    objPath,
    [
      `mtllib ${baseName}.mtl`,
      "v 0 0 0",
      "v 1 0 0",
      "v 0 1 0",
      "v 1 1 0",
      "usemtl interior_wall",
      "f 1 2 3",
      "f 2 4 3"
    ].join("\n"),
    "utf8"
  );
  await writeFile(mtlPath, `newmtl interior_wall\nmap_Kd ${textureName}\n`, "utf8");
  return { objPath, mtlPath };
}

test("evaluateArtifactCandidates selects the web-safe faithful candidate without regressing to baseline", async () => {
  const root = await mkdtemp(join(tmpdir(), "designer3d-candidates-"));
  try {
    const baseline = await writeTexturedMesh(root, "baseline", "baseline.png");
    const faithful = await writeTexturedMesh(root, "faithful", "faithful.png");
    const webAsset = await createWebTextureAsset(root, faithful.objPath, faithful.mtlPath);
    assert.ok(webAsset);

    const evaluation = await evaluateArtifactCandidates({
      sceneType: "interior",
      modelDir: root,
      meshCandidates: [
        {
          id: "meshroom-baseline",
          label: "Meshroom baseline",
          objPath: baseline.objPath,
          mtlPath: baseline.mtlPath
        },
        {
          id: "faithful-clean",
          label: "Malha fiel limpa",
          objPath: faithful.objPath,
          mtlPath: faithful.mtlPath
        },
        {
          id: "faithful-web",
          label: "Textura web segura",
          objPath: webAsset.objPath,
          mtlPath: webAsset.mtlPath
        }
      ],
      splatCandidate: null,
      atlasStats: webAsset.atlasStats,
      removedComponents: 1,
      removedFaces: 2,
      interiorVolumeStats: {
        source: "meshroom-cameras",
        cameraCount: 12,
        totalFaces: 4,
        volumeInteriorFaces: 2,
        cameraVisibleInteriorFaces: 0,
        ambiguousInteriorFaces: 0,
        exteriorShellFaces: 2,
        interiorTextureCoverage: 1,
        exteriorTextureLeakRatio: 0
      }
    });

    assert.equal(evaluation.selectedCandidate, "faithful-web");
    assert.equal(evaluation.renderability.faithfulNonEmpty, true);
    assert.equal(evaluation.viewerCompatibility.usesWebSafeTextures, true);
    assert.equal(evaluation.textureStats.interiorFaceCoverage, 1);
    assert.equal(evaluation.textureStats.exteriorNeutralizedFaces, 2);
    assert.equal(evaluation.textureStats.exteriorTextureLeakRatio, 0);

    const textureReport = JSON.parse(await readFile(evaluation.textureReportPath, "utf8")) as {
      selectedCandidate: string;
      interiorVolumeStats: { exteriorShellFaces: number } | null;
      candidates: Array<{ selected: boolean }>;
    };
    assert.equal(textureReport.selectedCandidate, "faithful-web");
    assert.equal(textureReport.interiorVolumeStats?.exteriorShellFaces, 2);
    assert.ok(textureReport.candidates.some((candidate) => candidate.selected));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evaluateArtifactCandidates blocks untextured faithful candidates from being selected", async () => {
  const root = await mkdtemp(join(tmpdir(), "designer3d-candidates-untextured-"));
  try {
    const baseline = await writeTexturedMesh(root, "baseline", "baseline.png");
    const faithfulObjPath = join(root, "faithful.obj");
    const faithfulMtlPath = join(root, "faithful.mtl");
    await writeFile(
      faithfulObjPath,
      [
        "mtllib faithful.mtl",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "usemtl interior_wall",
        "f 1 2 3"
      ].join("\n"),
      "utf8"
    );
    await writeFile(faithfulMtlPath, "newmtl interior_wall\nKd 0.7 0.7 0.7\n", "utf8");

    const evaluation = await evaluateArtifactCandidates({
      sceneType: "interior",
      modelDir: root,
      meshCandidates: [
        {
          id: "meshroom-baseline",
          label: "Meshroom baseline",
          objPath: baseline.objPath,
          mtlPath: baseline.mtlPath
        },
        {
          id: "faithful-clean",
          label: "Malha fiel limpa sem textura",
          objPath: faithfulObjPath,
          mtlPath: faithfulMtlPath
        }
      ],
      splatCandidate: null,
      atlasStats: {
        generatedAtlases: 1,
        maxAtlasSide: 256,
        downscaledTextures: 0,
        preservedOriginalTextures: 1
      },
      removedComponents: 0,
      removedFaces: 0
    });

    assert.equal(evaluation.selectedCandidate, "meshroom-baseline");
    const faithful = evaluation.candidates.find((candidate) => candidate.id === "faithful-clean");
    assert.equal(faithful?.publishable, false);
    assert.match(faithful?.reason ?? "", /sem textura fotografica/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evaluateArtifactCandidates selects renderable splat as final interior faithful candidate", async () => {
  const root = await mkdtemp(join(tmpdir(), "designer3d-candidates-splat-"));
  try {
    const baseline = await writeTexturedMesh(root, "baseline", "baseline.png");
    const splatPath = join(root, "splat.ply");
    await writeFile(splatPath, "ply\nformat ascii 1.0\nend_header\n", "utf8");

    const evaluation = await evaluateArtifactCandidates({
      sceneType: "interior",
      modelDir: root,
      meshCandidates: [
        {
          id: "meshroom-baseline",
          label: "Meshroom baseline",
          objPath: baseline.objPath,
          mtlPath: baseline.mtlPath
        }
      ],
      splatCandidate: {
        id: "splat",
        label: "Gaussian Splatting",
        splatPath,
        viewerUrl: "/api/jobs/example/artifacts/splat/viewer.html"
      },
      atlasStats: {
        generatedAtlases: 1,
        maxAtlasSide: 256,
        downscaledTextures: 0,
        preservedOriginalTextures: 1
      },
      removedComponents: 0,
      removedFaces: 0
    });

    assert.equal(evaluation.selectedCandidate, "splat");
    assert.equal(evaluation.selectedSplat?.splatPath, splatPath);
    assert.equal(evaluation.selectedMesh.id, "meshroom-baseline");
    assert.equal(evaluation.renderability.faithfulNonEmpty, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
