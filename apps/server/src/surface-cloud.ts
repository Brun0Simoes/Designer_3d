import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { PNG } from "pngjs";
import type { SceneType } from "./types.js";

const execFileAsync = promisify(execFile);

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface Vec2 {
  u: number;
  v: number;
}

interface FaceTriangle {
  positions: [number, number, number];
  texcoords: [number, number, number];
}

interface TextureImage {
  width: number;
  height: number;
  data: Uint8Array;
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function parseObjIndex(rawValue: string, length: number): number {
  const value = Number.parseInt(rawValue, 10);
  if (Number.isNaN(value) || value === 0) {
    return -1;
  }
  return value > 0 ? value - 1 : length + value;
}

function triangleArea(a: Vec3, b: Vec3, c: Vec3): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const acx = c.x - a.x;
  const acy = c.y - a.y;
  const acz = c.z - a.z;
  const crossX = aby * acz - abz * acy;
  const crossY = abz * acx - abx * acz;
  const crossZ = abx * acy - aby * acx;
  return 0.5 * Math.hypot(crossX, crossY, crossZ);
}

function barycentricSample(random: () => number): [number, number, number] {
  const r1 = random();
  const r2 = random();
  const sqrtR1 = Math.sqrt(r1);
  return [1 - sqrtR1, sqrtR1 * (1 - r2), sqrtR1 * r2];
}

function interpolateVec3(a: Vec3, b: Vec3, c: Vec3, weights: [number, number, number]): Vec3 {
  return {
    x: a.x * weights[0] + b.x * weights[1] + c.x * weights[2],
    y: a.y * weights[0] + b.y * weights[1] + c.y * weights[2],
    z: a.z * weights[0] + b.z * weights[1] + c.z * weights[2]
  };
}

function interpolateVec2(a: Vec2, b: Vec2, c: Vec2, weights: [number, number, number]): Vec2 {
  return {
    u: a.u * weights[0] + b.u * weights[1] + c.u * weights[2],
    v: a.v * weights[0] + b.v * weights[1] + c.v * weights[2]
  };
}

function sampleTexture(texture: TextureImage, uv: Vec2): [number, number, number] {
  const x = Math.max(0, Math.min(texture.width - 1, Math.round(uv.u * (texture.width - 1))));
  const y = Math.max(0, Math.min(texture.height - 1, Math.round((1 - uv.v) * (texture.height - 1))));
  const offset = (y * texture.width + x) * 4;
  return [texture.data[offset] ?? 220, texture.data[offset + 1] ?? 220, texture.data[offset + 2] ?? 220];
}

function getTargetPointCount(sceneType: SceneType, faceCount: number): number {
  const desired =
    sceneType === "object" ? 280_000 : sceneType === "exterior" ? 240_000 : 220_000;
  return Math.max(80_000, Math.min(desired, faceCount * 3));
}

async function resolveDiffuseTexture(modelDir: string, objPath: string): Promise<string | null> {
  const baseName = basename(objPath, extname(objPath));
  const mtlPath = join(modelDir, `${baseName}.mtl`);
  const rawMtl = await readFile(mtlPath, "utf8").catch(() => null);
  if (!rawMtl) {
    return null;
  }

  const mapLine = rawMtl
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.toLowerCase().startsWith("map_kd "));
  if (!mapLine) {
    return null;
  }

  const relativeTexture = mapLine.slice("map_Kd ".length).trim();
  return join(modelDir, relativeTexture);
}

async function loadTexture(texturePath: string): Promise<TextureImage> {
  const buffer = await readFile(texturePath);
  const png = PNG.sync.read(buffer);
  return {
    width: png.width,
    height: png.height,
    data: png.data
  };
}

async function parseObjTriangles(objPath: string): Promise<{ positions: Vec3[]; texcoords: Vec2[]; faces: FaceTriangle[] }> {
  const rawObj = await readFile(objPath, "utf8");
  const positions: Vec3[] = [];
  const texcoords: Vec2[] = [];
  const faces: FaceTriangle[] = [];

  for (const rawLine of rawObj.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    if (line.startsWith("v ")) {
      const [xRaw, yRaw, zRaw] = line.slice(2).trim().split(/\s+/);
      const x = Number.parseFloat(xRaw ?? "");
      const y = Number.parseFloat(yRaw ?? "");
      const z = Number.parseFloat(zRaw ?? "");
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        positions.push({ x, y, z });
      }
      continue;
    }

    if (line.startsWith("vt ")) {
      const [uRaw, vRaw] = line.slice(3).trim().split(/\s+/);
      const u = Number.parseFloat(uRaw ?? "");
      const v = Number.parseFloat(vRaw ?? "");
      if (Number.isFinite(u) && Number.isFinite(v)) {
        texcoords.push({ u, v });
      }
      continue;
    }

    if (!line.startsWith("f ")) {
      continue;
    }

    const entries = line
      .slice(2)
      .trim()
      .split(/\s+/)
      .map((token) => token.split("/"));
    if (entries.length < 3) {
      continue;
    }

    for (let index = 1; index < entries.length - 1; index += 1) {
      const triplet = [entries[0], entries[index], entries[index + 1]] as const;
      const positionIndices = triplet.map((parts) => parseObjIndex(parts[0] ?? "", positions.length));
      const texcoordIndices = triplet.map((parts) => parseObjIndex(parts[1] ?? "", texcoords.length));
      if (positionIndices.some((value) => value < 0 || value >= positions.length)) {
        continue;
      }
      if (texcoordIndices.some((value) => value < 0 || value >= texcoords.length)) {
        continue;
      }

      faces.push({
        positions: positionIndices as [number, number, number],
        texcoords: texcoordIndices as [number, number, number]
      });
    }
  }

  return { positions, texcoords, faces };
}

async function ensurePreviewTexture(texturePath: string): Promise<string> {
  const previewBase = `${basename(texturePath, extname(texturePath))}.preview.png`;
  const previewPath = join(dirname(texturePath), previewBase);
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        texturePath,
        "-vf",
        "scale=4096:-2:force_original_aspect_ratio=decrease",
        previewPath
      ],
      { windowsHide: true }
    );
    return previewPath;
  } catch {
    return texturePath;
  }
}

export async function buildSurfaceCloudFromObj(
  objPath: string,
  sceneType: SceneType,
  outputPath: string
): Promise<{ pointCount: number } | null> {
  const modelDir = dirname(objPath);
  const diffuseTexture = await resolveDiffuseTexture(modelDir, objPath);
  if (!diffuseTexture) {
    return null;
  }

  const previewTexturePath = await ensurePreviewTexture(diffuseTexture);
  const [{ positions, texcoords, faces }, texture] = await Promise.all([
    parseObjTriangles(objPath),
    loadTexture(previewTexturePath)
  ]);

  if (!faces.length) {
    return null;
  }

  const targetPoints = getTargetPointCount(sceneType, faces.length);
  const areas = faces.map((face) => {
    const a = positions[face.positions[0]]!;
    const b = positions[face.positions[1]]!;
    const c = positions[face.positions[2]]!;
    return triangleArea(a, b, c);
  });
  const totalArea = areas.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(totalArea) || totalArea <= 0) {
    return null;
  }

  let emitted = 0;
  let accumulatedSamples = 0;
  const random = createSeededRandom(0x3d2026);
  const lines: string[] = [];

  for (let index = 0; index < faces.length; index += 1) {
    const face = faces[index]!;
    const area = areas[index]!;
    accumulatedSamples += (area / totalArea) * targetPoints;
    let samplesForFace = Math.floor(accumulatedSamples) - emitted;
    if (samplesForFace <= 0 && emitted < targetPoints) {
      samplesForFace = 1;
    }
    if (emitted + samplesForFace > targetPoints) {
      samplesForFace = targetPoints - emitted;
    }
    if (samplesForFace <= 0) {
      continue;
    }

    const a = positions[face.positions[0]]!;
    const b = positions[face.positions[1]]!;
    const c = positions[face.positions[2]]!;
    const ta = texcoords[face.texcoords[0]]!;
    const tb = texcoords[face.texcoords[1]]!;
    const tc = texcoords[face.texcoords[2]]!;

    for (let sampleIndex = 0; sampleIndex < samplesForFace; sampleIndex += 1) {
      const weights = barycentricSample(random);
      const point = interpolateVec3(a, b, c, weights);
      const uv = interpolateVec2(ta, tb, tc, weights);
      const [r, g, bValue] = sampleTexture(texture, uv);
      lines.push(
        `${point.x.toFixed(6)} ${point.y.toFixed(6)} ${point.z.toFixed(6)} ${r} ${g} ${bValue}`
      );
      emitted += 1;
    }

    if (emitted >= targetPoints) {
      break;
    }
  }

  const header = [
    "ply",
    "format ascii 1.0",
    `element vertex ${lines.length}`,
    "property float x",
    "property float y",
    "property float z",
    "property uchar red",
    "property uchar green",
    "property uchar blue",
    "end_header"
  ].join("\n");

  await writeFile(outputPath, `${header}\n${lines.join("\n")}\n`, "utf8");
  return { pointCount: lines.length };
}
