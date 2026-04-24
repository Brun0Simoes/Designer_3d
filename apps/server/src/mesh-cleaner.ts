import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { MeshroomCameraPoseSet } from "./meshroom-camera-poses.js";
import type { InteriorVolumeStats, ReferenceFrame, SceneType } from "./types.js";

interface Vertex3 {
  x: number;
  y: number;
  z: number;
}

interface FaceVertexRef {
  v: number;
  vt: number | null;
  vn: number | null;
}

interface FaceRecord {
  vertices: FaceVertexRef[];
  material: string | null;
}

interface FaceGeometry {
  center: Vertex3;
  normal: Vertex3;
  normalLength: number;
}

interface ComponentStats {
  faceIndexes: number[];
  vertexIndexes: number[];
  min: Vertex3;
  max: Vertex3;
  center: Vertex3;
  faceCount: number;
  coverage: number;
}

interface InteriorComponentStats extends ComponentStats {
  cameraSupportTotal: number;
  cameraVisibleFaces: number;
  volumeFaces: number;
  ambiguousFaces: number;
}

interface Bounds3 {
  min: Vertex3;
  max: Vertex3;
}

interface CameraView {
  center: Vertex3;
  forward: Vertex3 | null;
}

interface ParsedObj {
  mtllibs: string[];
  vertices: Vertex3[];
  texCoords: string[];
  normals: string[];
  faces: FaceRecord[];
}

export interface FaithfulMeshArtifact {
  objPath: string;
  fileName: string;
  removedComponents: number;
  removedFaces: number;
  keptFaces: number;
  referenceFrame: ReferenceFrame | null;
  interiorVolumeStats: InteriorVolumeStats | null;
}

export interface PrepareFaithfulMeshOptions {
  cameraPoses?: MeshroomCameraPoseSet | null;
}

function quantile(values: number[], ratio: number): number {
  if (!values.length) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[index] ?? sorted[sorted.length - 1] ?? 0;
}

function estimateInteriorBaseTrimY(values: number[]): number {
  if (values.length < 128) {
    return quantile(values, 0.2);
  }

  const ratios = [0.12, 0.16, 0.2, 0.24, 0.28, 0.32, 0.36, 0.4, 0.44, 0.48, 0.52];
  let bestLower = quantile(values, ratios[0]!);
  let bestUpper = quantile(values, ratios[1]!);
  let largestGap = bestUpper - bestLower;

  for (let index = 0; index < ratios.length - 1; index += 1) {
    const lower = quantile(values, ratios[index]!);
    const upper = quantile(values, ratios[index + 1]!);
    const gap = upper - lower;
    if (gap > largestGap) {
      largestGap = gap;
      bestLower = lower;
      bestUpper = upper;
    }
  }

  return bestLower + (bestUpper - bestLower) * 0.45;
}

function parseFaceToken(token: string): FaceVertexRef | null {
  const [vRaw, vtRaw, vnRaw] = token.split("/");
  const v = Number.parseInt(vRaw ?? "", 10);
  if (!Number.isFinite(v) || v <= 0) {
    return null;
  }

  const vt = vtRaw ? Number.parseInt(vtRaw, 10) : null;
  const vn = vnRaw ? Number.parseInt(vnRaw, 10) : null;
  return {
    v,
    vt: Number.isFinite(vt) && (vt ?? 0) > 0 ? vt : null,
    vn: Number.isFinite(vn) && (vn ?? 0) > 0 ? vn : null
  };
}

function parseObj(raw: string): ParsedObj {
  const mtllibs: string[] = [];
  const vertices: Vertex3[] = [];
  const texCoords: string[] = [];
  const normals: string[] = [];
  const faces: FaceRecord[] = [];
  let activeMaterial: string | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    if (line.startsWith("mtllib ")) {
      mtllibs.push(line.slice(7).trim());
      continue;
    }

    if (line.startsWith("usemtl ")) {
      activeMaterial = line.slice(7).trim() || null;
      continue;
    }

    if (line.startsWith("v ")) {
      const [xRaw, yRaw, zRaw] = line.slice(2).trim().split(/\s+/).slice(0, 3);
      const x = Number.parseFloat(xRaw ?? "");
      const y = Number.parseFloat(yRaw ?? "");
      const z = Number.parseFloat(zRaw ?? "");
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        vertices.push({ x, y, z });
      }
      continue;
    }

    if (line.startsWith("vt ")) {
      texCoords.push(line);
      continue;
    }

    if (line.startsWith("vn ")) {
      normals.push(line);
      continue;
    }

    if (!line.startsWith("f ")) {
      continue;
    }

    const refs = line
      .slice(2)
      .trim()
      .split(/\s+/)
      .map(parseFaceToken)
      .filter((value): value is FaceVertexRef => Boolean(value));

    if (refs.length < 3) {
      continue;
    }

    for (let index = 1; index < refs.length - 1; index += 1) {
      faces.push({
        vertices: [refs[0]!, refs[index]!, refs[index + 1]!],
        material: activeMaterial
      });
    }
  }

  return { mtllibs, vertices, texCoords, normals, faces };
}

function formatVertexReference(
  ref: FaceVertexRef,
  vMap: Map<number, number>,
  vtMap: Map<number, number>,
  vnMap: Map<number, number>,
  includeNormal = true
): string {
  const mappedV = vMap.get(ref.v) ?? 0;
  const mappedVt = ref.vt ? vtMap.get(ref.vt) ?? 0 : 0;
  const mappedVn = includeNormal && ref.vn ? vnMap.get(ref.vn) ?? 0 : 0;

  if (mappedVt && mappedVn) {
    return `${mappedV}/${mappedVt}/${mappedVn}`;
  }
  if (mappedVt) {
    return `${mappedV}/${mappedVt}`;
  }
  if (mappedVn) {
    return `${mappedV}//${mappedVn}`;
  }
  return String(mappedV);
}

function formatFaceReferences(
  face: FaceRecord,
  vMap: Map<number, number>,
  vtMap: Map<number, number>,
  vnMap: Map<number, number>,
  reverse = false,
  includeNormals = true
): string {
  const refs = reverse ? [...face.vertices].reverse() : face.vertices;
  return refs.map((ref) => formatVertexReference(ref, vMap, vtMap, vnMap, includeNormals)).join(" ");
}

function sanitizeMaterialName(name: string): string {
  const sanitized = name.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return sanitized || "material";
}

function computeFaceGeometry(face: FaceRecord, vertices: Vertex3[]): FaceGeometry | null {
  const [firstRef, secondRef, thirdRef] = face.vertices;
  const first = firstRef ? vertices[firstRef.v - 1] : null;
  const second = secondRef ? vertices[secondRef.v - 1] : null;
  const third = thirdRef ? vertices[thirdRef.v - 1] : null;
  if (!first || !second || !third) {
    return null;
  }

  const ab = {
    x: second.x - first.x,
    y: second.y - first.y,
    z: second.z - first.z
  };
  const ac = {
    x: third.x - first.x,
    y: third.y - first.y,
    z: third.z - first.z
  };
  const normal = {
    x: ab.y * ac.z - ab.z * ac.y,
    y: ab.z * ac.x - ab.x * ac.z,
    z: ab.x * ac.y - ab.y * ac.x
  };
  const normalLength = Math.hypot(normal.x, normal.y, normal.z);

  return {
    center: {
      x: (first.x + second.x + third.x) / 3,
      y: (first.y + second.y + third.y) / 3,
      z: (first.z + second.z + third.z) / 3
    },
    normal,
    normalLength
  };
}

function isExteriorInteriorSurface(
  face: FaceRecord,
  vertices: Vertex3[],
  worldMin: Vertex3,
  worldMax: Vertex3,
  referenceFrame: ReferenceFrame | null
): boolean {
  const geometry = computeFaceGeometry(face, vertices);
  if (!geometry || geometry.normalLength <= Number.EPSILON) {
    return false;
  }

  const worldSizeX = Math.max(worldMax.x - worldMin.x, 1);
  const worldSizeY = Math.max(worldMax.y - worldMin.y, 1);
  const worldSizeZ = Math.max(worldMax.z - worldMin.z, 1);
  const marginX = Math.max(worldSizeX * 0.08, 0.18);
  const marginZ = Math.max(worldSizeZ * 0.08, 0.18);
  const verticalMargin = Math.max((referenceFrame?.roomHeight ?? worldSizeY) * 0.05, 0.12);
  const center = geometry.center;

  if (referenceFrame) {
    if (center.y < referenceFrame.floorY - verticalMargin || center.y > referenceFrame.ceilingY + verticalMargin) {
      return true;
    }
  }

  const sceneCenter = {
    x: (worldMin.x + worldMax.x) / 2,
    y: (worldMin.y + worldMax.y) / 2,
    z: (worldMin.z + worldMax.z) / 2
  };
  const offset = {
    x: center.x - sceneCenter.x,
    y: center.y - sceneCenter.y,
    z: center.z - sceneCenter.z
  };
  const offsetLength = Math.hypot(offset.x, offset.y, offset.z);
  if (offsetLength <= Number.EPSILON) {
    return false;
  }

  const normalUnit = {
    x: geometry.normal.x / geometry.normalLength,
    y: geometry.normal.y / geometry.normalLength,
    z: geometry.normal.z / geometry.normalLength
  };
  const outwardDot = (normalUnit.x * offset.x + normalUnit.y * offset.y + normalUnit.z * offset.z) / offsetLength;
  const nearXBoundary = center.x <= worldMin.x + marginX || center.x >= worldMax.x - marginX;
  const nearZBoundary = center.z <= worldMin.z + marginZ || center.z >= worldMax.z - marginZ;
  const mostlyVertical = Math.abs(normalUnit.y) < 0.72;

  return mostlyVertical && (nearXBoundary || nearZBoundary) && outwardDot > 0.18;
}

type InteriorFaceClass = "volume-interior" | "camera-visible-interior" | "ambiguous-interior" | "exterior-shell";

interface InteriorFaceClassification {
  kind: InteriorFaceClass;
  cameraSupport: number;
}

interface InteriorVolumeClassifier {
  source: "meshroom-cameras" | "fallback";
  cameraCount: number;
  cameraCenters: Vertex3[];
  cameraViews: CameraView[];
  interiorBounds: Bounds3;
  roomDiagonal: number;
  closeSupportDistance: number;
  shellDistance: number;
  floorY: number;
  ceilingY: number;
  verticalShellMargin: number;
}

function boundsSpan(bounds: Bounds3): Vertex3 {
  return {
    x: Math.max(bounds.max.x - bounds.min.x, 0),
    y: Math.max(bounds.max.y - bounds.min.y, 0),
    z: Math.max(bounds.max.z - bounds.min.z, 0)
  };
}

function distance(left: Vertex3, right: Vertex3): number {
  return Math.hypot(left.x - right.x, left.y - right.y, left.z - right.z);
}

function normalize(vector: Vertex3): Vertex3 | null {
  const length = Math.hypot(vector.x, vector.y, vector.z);
  if (length <= Number.EPSILON) {
    return null;
  }
  return {
    x: vector.x / length,
    y: vector.y / length,
    z: vector.z / length
  };
}

function cameraForwardFromRotation(rotation: number[]): Vertex3 | null {
  if (rotation.length < 9) {
    return null;
  }

  return normalize({
    x: rotation[2] ?? 0,
    y: rotation[5] ?? 0,
    z: rotation[8] ?? 0
  });
}

function distanceOutsideBounds(point: Vertex3, bounds: Bounds3): number {
  const dx = point.x < bounds.min.x ? bounds.min.x - point.x : point.x > bounds.max.x ? point.x - bounds.max.x : 0;
  const dy = point.y < bounds.min.y ? bounds.min.y - point.y : point.y > bounds.max.y ? point.y - bounds.max.y : 0;
  const dz = point.z < bounds.min.z ? bounds.min.z - point.z : point.z > bounds.max.z ? point.z - bounds.max.z : 0;
  return Math.hypot(dx, dy, dz);
}

function isInsideBounds(point: Vertex3, bounds: Bounds3): boolean {
  return (
    point.x >= bounds.min.x &&
    point.x <= bounds.max.x &&
    point.y >= bounds.min.y &&
    point.y <= bounds.max.y &&
    point.z >= bounds.min.z &&
    point.z <= bounds.max.z
  );
}

function isNearWorldBoundary(point: Vertex3, worldMin: Vertex3, worldMax: Vertex3): boolean {
  const spanX = Math.max(worldMax.x - worldMin.x, 1);
  const spanY = Math.max(worldMax.y - worldMin.y, 1);
  const spanZ = Math.max(worldMax.z - worldMin.z, 1);
  const marginX = spanX * 0.08;
  const marginY = spanY * 0.06;
  const marginZ = spanZ * 0.08;
  return (
    point.x <= worldMin.x + marginX ||
    point.x >= worldMax.x - marginX ||
    point.y <= worldMin.y + marginY ||
    point.y >= worldMax.y - marginY ||
    point.z <= worldMin.z + marginZ ||
    point.z >= worldMax.z - marginZ
  );
}

function buildInteriorVolumeClassifier(
  cameraPoses: MeshroomCameraPoseSet | null | undefined,
  worldMin: Vertex3,
  worldMax: Vertex3,
  referenceFrame: ReferenceFrame | null
): InteriorVolumeClassifier {
  const worldBounds = { min: worldMin, max: worldMax };
  const worldSpan = boundsSpan(worldBounds);
  const worldDiagonal = Math.max(Math.hypot(worldSpan.x, worldSpan.y, worldSpan.z), 1);

  if (!cameraPoses?.cameras.length) {
    return {
      source: "fallback",
      cameraCount: 0,
      cameraCenters: [],
      cameraViews: [],
      interiorBounds: worldBounds,
      roomDiagonal: worldDiagonal,
      closeSupportDistance: worldDiagonal * 0.16,
      shellDistance: worldDiagonal * 0.12,
      floorY: worldMin.y,
      ceilingY: worldMax.y,
      verticalShellMargin: Math.max(worldSpan.y * 0.08, 0.04)
    };
  }

  const cameraSpan = boundsSpan(cameraPoses.bounds);
  const padX = Math.max(cameraSpan.x * 0.15, worldSpan.x * 0.06, 0.08);
  const padZ = Math.max(cameraSpan.z * 0.15, worldSpan.z * 0.06, 0.08);
  const roomHeight = Math.max(referenceFrame?.roomHeight ?? worldSpan.y, 0.5);
  const yMin = referenceFrame ? referenceFrame.floorY - roomHeight * 0.08 : cameraPoses.bounds.min.y - Math.max(cameraSpan.y * 0.08, worldSpan.y * 0.08);
  const yMax = referenceFrame ? referenceFrame.ceilingY + roomHeight * 0.08 : cameraPoses.bounds.max.y + Math.max(cameraSpan.y * 0.08, worldSpan.y * 0.08);

  const interiorBounds = {
    min: {
      x: cameraPoses.bounds.min.x - padX,
      y: yMin,
      z: cameraPoses.bounds.min.z - padZ
    },
    max: {
      x: cameraPoses.bounds.max.x + padX,
      y: yMax,
      z: cameraPoses.bounds.max.z + padZ
    }
  };

  return {
    source: "meshroom-cameras",
    cameraCount: cameraPoses.cameras.length,
    cameraCenters: cameraPoses.cameras.map((camera) => camera.center),
    cameraViews: cameraPoses.cameras.map((camera) => ({
      center: camera.center,
      forward: cameraForwardFromRotation(camera.rotation)
    })),
    interiorBounds,
    roomDiagonal: worldDiagonal,
    closeSupportDistance: Math.max(worldDiagonal * 0.16, 0.16),
    shellDistance: Math.max(worldDiagonal * 0.09, 0.12),
    floorY: referenceFrame?.floorY ?? interiorBounds.min.y,
    ceilingY: referenceFrame?.ceilingY ?? interiorBounds.max.y,
    verticalShellMargin: Math.max(roomHeight * 0.08, worldSpan.y * 0.035, 0.04)
  };
}

function countCameraSupport(geometry: FaceGeometry, classifier: InteriorVolumeClassifier): number {
  if (classifier.source === "fallback" || geometry.normalLength <= Number.EPSILON) {
    return 0;
  }

  const normalUnit = {
    x: geometry.normal.x / geometry.normalLength,
    y: geometry.normal.y / geometry.normalLength,
    z: geometry.normal.z / geometry.normalLength
  };
  let support = 0;
  const maxDistance = classifier.roomDiagonal * 1.35;

  for (const cameraView of classifier.cameraViews) {
    const cameraCenter = cameraView.center;
    const vectorFromCamera = {
      x: geometry.center.x - cameraCenter.x,
      y: geometry.center.y - cameraCenter.y,
      z: geometry.center.z - cameraCenter.z
    };
    const vectorToCamera = {
      x: cameraCenter.x - geometry.center.x,
      y: cameraCenter.y - geometry.center.y,
      z: cameraCenter.z - geometry.center.z
    };
    const cameraDistance = Math.hypot(vectorToCamera.x, vectorToCamera.y, vectorToCamera.z);
    if (cameraDistance <= Number.EPSILON || cameraDistance > maxDistance) {
      continue;
    }

    if (cameraView.forward) {
      const viewDot =
        (cameraView.forward.x * vectorFromCamera.x +
          cameraView.forward.y * vectorFromCamera.y +
          cameraView.forward.z * vectorFromCamera.z) /
        cameraDistance;
      if (viewDot < 0.12) {
        continue;
      }
    }

    const frontDot =
      (normalUnit.x * vectorToCamera.x + normalUnit.y * vectorToCamera.y + normalUnit.z * vectorToCamera.z) /
      cameraDistance;
    if (frontDot > 0.08 || cameraDistance <= classifier.closeSupportDistance) {
      support += 1;
      if (support >= 3) {
        return support;
      }
    }
  }

  return support;
}

function nearestCameraCenter(point: Vertex3, classifier: InteriorVolumeClassifier): Vertex3 | null {
  if (classifier.source === "fallback" || !classifier.cameraCenters.length) {
    return null;
  }

  let nearest: Vertex3 | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const cameraCenter of classifier.cameraCenters) {
    const cameraDistance = distance(point, cameraCenter);
    if (cameraDistance < nearestDistance) {
      nearest = cameraCenter;
      nearestDistance = cameraDistance;
    }
  }
  return nearest;
}

function shouldReverseFaceTowardInteriorCamera(face: FaceRecord, vertices: Vertex3[], classifier: InteriorVolumeClassifier): boolean {
  const geometry = computeFaceGeometry(face, vertices);
  if (!geometry || geometry.normalLength <= Number.EPSILON) {
    return false;
  }

  const cameraCenter = nearestCameraCenter(geometry.center, classifier);
  if (!cameraCenter) {
    return false;
  }

  const vectorToCamera = {
    x: cameraCenter.x - geometry.center.x,
    y: cameraCenter.y - geometry.center.y,
    z: cameraCenter.z - geometry.center.z
  };
  const dot = geometry.normal.x * vectorToCamera.x + geometry.normal.y * vectorToCamera.y + geometry.normal.z * vectorToCamera.z;
  return dot < 0;
}

function classifyInteriorFace(
  face: FaceRecord,
  vertices: Vertex3[],
  classifier: InteriorVolumeClassifier,
  worldMin: Vertex3,
  worldMax: Vertex3
): InteriorFaceClassification {
  const geometry = computeFaceGeometry(face, vertices);
  if (!geometry) {
    return { kind: "ambiguous-interior", cameraSupport: 0 };
  }

  if (classifier.source === "fallback") {
    return { kind: "ambiguous-interior", cameraSupport: 0 };
  }

  const outsideDistance = distanceOutsideBounds(geometry.center, classifier.interiorBounds);
  const nearBoundary = isNearWorldBoundary(geometry.center, worldMin, worldMax);
  const nearestCameraDistance = classifier.cameraCenters.reduce(
    (nearest, cameraCenter) => Math.min(nearest, distance(geometry.center, cameraCenter)),
    Number.POSITIVE_INFINITY
  );
  const cameraSupport = countCameraSupport(geometry, classifier);
  const belowInterior = geometry.center.y < classifier.floorY - classifier.verticalShellMargin;
  const aboveInterior = geometry.center.y > classifier.ceilingY + classifier.verticalShellMargin;
  if ((belowInterior || aboveInterior) && cameraSupport < 2 && nearestCameraDistance > classifier.closeSupportDistance * 0.9) {
    return { kind: "exterior-shell", cameraSupport: 0 };
  }

  if (cameraSupport >= 2) {
    return { kind: "camera-visible-interior", cameraSupport };
  }

  const farOutsideWalkVolume = outsideDistance >= classifier.shellDistance && nearestCameraDistance > classifier.roomDiagonal * 0.42;
  if (farOutsideWalkVolume) {
    return { kind: "exterior-shell", cameraSupport };
  }

  const insideInteriorVolume = isInsideBounds(geometry.center, classifier.interiorBounds);
  if (insideInteriorVolume && !nearBoundary) {
    return { kind: "volume-interior", cameraSupport };
  }

  if (insideInteriorVolume && nearestCameraDistance <= classifier.roomDiagonal * 0.32) {
    return { kind: "ambiguous-interior", cameraSupport };
  }

  if (
    outsideDistance >= classifier.shellDistance &&
    nearBoundary &&
    nearestCameraDistance > classifier.closeSupportDistance * 1.35
  ) {
    return { kind: "exterior-shell", cameraSupport };
  }

  if (outsideDistance >= classifier.roomDiagonal * 0.24 && nearestCameraDistance > classifier.roomDiagonal * 0.42) {
    return { kind: "exterior-shell", cameraSupport };
  }

  return { kind: "ambiguous-interior", cameraSupport };
}

function buildInteriorVolumeStats(
  classifier: InteriorVolumeClassifier,
  classifications: Iterable<InteriorFaceClassification>,
  keptFaces: FaceRecord[]
): InteriorVolumeStats {
  let volumeInteriorFaces = 0;
  let cameraVisibleInteriorFaces = 0;
  let ambiguousInteriorFaces = 0;
  let exteriorShellFaces = 0;
  let interiorTexturedFaces = 0;

  const classificationList = [...classifications];
  for (const [index, classification] of classificationList.entries()) {
    const face = keptFaces[index];
    if (classification.kind === "exterior-shell") {
      exteriorShellFaces += 1;
      continue;
    }

    if (classification.kind === "volume-interior") {
      volumeInteriorFaces += 1;
    } else if (classification.kind === "camera-visible-interior") {
      cameraVisibleInteriorFaces += 1;
    } else {
      ambiguousInteriorFaces += 1;
    }

    if (face?.material) {
      interiorTexturedFaces += 1;
    }
  }

  const interiorFaces = volumeInteriorFaces + cameraVisibleInteriorFaces + ambiguousInteriorFaces;
  return {
    source: classifier.source,
    cameraCount: classifier.cameraCount,
    totalFaces: keptFaces.length,
    volumeInteriorFaces,
    cameraVisibleInteriorFaces,
    ambiguousInteriorFaces,
    exteriorShellFaces,
    interiorTextureCoverage: Math.round((interiorFaces > 0 ? interiorTexturedFaces / interiorFaces : 0) * 1000) / 1000,
    exteriorTextureLeakRatio: 0
  };
}

async function readSourceMaterialBlocks(sourceObjPath: string, mtllibs: string[]): Promise<Map<string, string[]>> {
  const blocks = new Map<string, string[]>();
  const sourceDir = dirname(sourceObjPath);

  for (const mtllib of mtllibs) {
    try {
      const raw = await readFile(join(sourceDir, mtllib), "utf8");
      let activeName: string | null = null;
      let activeLines: string[] = [];

      const flush = () => {
        if (activeName) {
          blocks.set(activeName, activeLines);
        }
      };

      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.toLowerCase().startsWith("newmtl ")) {
          flush();
          activeName = line.slice(7).trim() || null;
          activeLines = [];
          continue;
        }

        if (activeName) {
          activeLines.push(rawLine);
        }
      }
      flush();
    } catch {
      // Missing MTL should not block mesh publication; fallback materials are emitted below.
    }
  }

  return blocks;
}

function buildPrefixedMaterialMap(materials: Iterable<string | null>, prefix: string, defaultName: string): Map<string | null, string> {
  const map = new Map<string | null, string>();
  const usedNames = new Set(["exterior_shell", defaultName]);
  map.set(null, defaultName);

  for (const material of [...materials].filter((value): value is string => Boolean(value)).sort()) {
    if (map.has(material)) {
      continue;
    }

    const baseName = `${prefix}_${sanitizeMaterialName(material)}`;
    let candidate = baseName;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${baseName}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidate);
    map.set(material, candidate);
  }

  return map;
}

async function writeFaithfulInteriorMtl(
  sourceObjPath: string,
  destinationDir: string,
  faithfulMtlName: string,
  sourceMtllibs: string[],
  materialMap: Map<string | null, string>
): Promise<void> {
  const sourceBlocks = await readSourceMaterialBlocks(sourceObjPath, sourceMtllibs);
  const lines: string[] = [
    "newmtl exterior_shell",
    "Ka 0.12 0.12 0.12",
    "Kd 0.62 0.62 0.58",
    "Ks 0 0 0",
    "illum 1",
    "",
    "newmtl interior_default",
    "Ka 0.1 0.1 0.1",
    "Kd 0.82 0.82 0.78",
    "Ks 0 0 0",
    "illum 1"
  ];

  for (const [sourceMaterial, targetMaterial] of materialMap) {
    if (!sourceMaterial) {
      continue;
    }

    const sourceLines = sourceBlocks.get(sourceMaterial);
    lines.push("", `newmtl ${targetMaterial}`);
    if (sourceLines?.length) {
      lines.push(...sourceLines.filter((line) => !line.trim().toLowerCase().startsWith("newmtl ")));
    } else {
      lines.push("Ka 0.1 0.1 0.1", "Kd 0.9 0.9 0.86", "Ks 0 0 0", "illum 1");
    }
  }

  await writeFile(join(destinationDir, faithfulMtlName), `${lines.join("\n")}\n`, "utf8");
}

function computeReferenceFrame(vertices: Vertex3[]): ReferenceFrame | null {
  if (vertices.length < 8) {
    return null;
  }

  const mean = vertices.reduce(
    (accumulator, point) => ({
      x: accumulator.x + point.x / vertices.length,
      z: accumulator.z + point.z / vertices.length
    }),
    { x: 0, z: 0 }
  );

  let xx = 0;
  let zz = 0;
  let xz = 0;
  for (const point of vertices) {
    const dx = point.x - mean.x;
    const dz = point.z - mean.z;
    xx += dx * dx;
    zz += dz * dz;
    xz += dx * dz;
  }

  const principalAngle = 0.5 * Math.atan2(2 * xz, xx - zz);
  const quarterTurn = Math.PI / 2;
  const dominantAngle = principalAngle - Math.round(principalAngle / quarterTurn) * quarterTurn;
  const yValues = vertices.map((vertex) => vertex.y);
  const floorY = quantile(yValues, 0.08);
  const ceilingY = quantile(yValues, 0.92);
  const roomHeight = Math.max(ceilingY - floorY, 1);

  return {
    dominantAngle,
    floorY,
    ceilingY,
    roomHeight,
    source: "mesh-bounds",
    confidence: Math.max(0.25, Math.min(0.88, vertices.length / 12000))
  };
}

function componentFromFaceIndexes(faceIndexes: number[], faces: FaceRecord[], vertices: Vertex3[], worldSpanX: number, worldSpanZ: number): ComponentStats {
  const vertexIndexSet = new Set<number>();
  let min = { x: Number.POSITIVE_INFINITY, y: Number.POSITIVE_INFINITY, z: Number.POSITIVE_INFINITY };
  let max = { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY, z: Number.NEGATIVE_INFINITY };

  for (const faceIndex of faceIndexes) {
    for (const ref of faces[faceIndex]!.vertices) {
      vertexIndexSet.add(ref.v);
      const vertex = vertices[ref.v - 1]!;
      min = {
        x: Math.min(min.x, vertex.x),
        y: Math.min(min.y, vertex.y),
        z: Math.min(min.z, vertex.z)
      };
      max = {
        x: Math.max(max.x, vertex.x),
        y: Math.max(max.y, vertex.y),
        z: Math.max(max.z, vertex.z)
      };
    }
  }

  const coverage =
    ((max.x - min.x) * (max.z - min.z)) /
    Math.max(worldSpanX * worldSpanZ, Number.EPSILON);

  return {
    faceIndexes,
    vertexIndexes: [...vertexIndexSet],
    min,
    max,
    center: {
      x: (min.x + max.x) / 2,
      y: (min.y + max.y) / 2,
      z: (min.z + max.z) / 2
    },
    faceCount: faceIndexes.length,
    coverage
  };
}

function buildSubsetComponents(
  faceIndexes: number[],
  faces: FaceRecord[],
  vertices: Vertex3[],
  worldSpanX: number,
  worldSpanZ: number,
  classifications: InteriorFaceClassification[] | null = null
): InteriorComponentStats[] {
  if (!faceIndexes.length) {
    return [];
  }

  const allowedFaceIndexes = new Set(faceIndexes);
  const faceAdjacency = new Map<number, number[]>();
  const vertexToFaces = new Map<number, number[]>();

  for (const faceIndex of faceIndexes) {
    const face = faces[faceIndex];
    if (!face) {
      continue;
    }

    for (const ref of face.vertices) {
      const connectedFaces = vertexToFaces.get(ref.v) ?? [];
      connectedFaces.push(faceIndex);
      vertexToFaces.set(ref.v, connectedFaces);
    }
  }

  for (const faceIndex of faceIndexes) {
    const neighbors = new Set<number>();
    const face = faces[faceIndex];
    if (!face) {
      continue;
    }

    for (const ref of face.vertices) {
      const connectedFaces = vertexToFaces.get(ref.v) ?? [];
      for (const candidate of connectedFaces) {
        if (candidate !== faceIndex && allowedFaceIndexes.has(candidate)) {
          neighbors.add(candidate);
        }
      }
    }

    faceAdjacency.set(faceIndex, [...neighbors]);
  }

  const visited = new Set<number>();
  const components: InteriorComponentStats[] = [];
  for (const faceIndex of faceIndexes) {
    if (visited.has(faceIndex)) {
      continue;
    }

    const queue = [faceIndex];
    const componentFaceIndexes: number[] = [];
    visited.add(faceIndex);

    while (queue.length) {
      const currentFaceIndex = queue.pop()!;
      componentFaceIndexes.push(currentFaceIndex);
      for (const neighbor of faceAdjacency.get(currentFaceIndex) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          queue.push(neighbor);
        }
      }
    }

    const baseComponent = componentFromFaceIndexes(componentFaceIndexes, faces, vertices, worldSpanX, worldSpanZ);
    let cameraSupportTotal = 0;
    let cameraVisibleFaces = 0;
    let volumeFaces = 0;
    let ambiguousFaces = 0;

    if (classifications) {
      for (const currentFaceIndex of componentFaceIndexes) {
        const classification = classifications[currentFaceIndex];
        if (!classification) {
          ambiguousFaces += 1;
          continue;
        }
        cameraSupportTotal += classification.cameraSupport;
        if (classification.kind === "camera-visible-interior") {
          cameraVisibleFaces += 1;
        } else if (classification.kind === "volume-interior") {
          volumeFaces += 1;
        } else if (classification.kind === "ambiguous-interior") {
          ambiguousFaces += 1;
        }
      }
    }

    components.push({
      ...baseComponent,
      cameraSupportTotal,
      cameraVisibleFaces,
      volumeFaces,
      ambiguousFaces
    });
  }

  return components;
}

function selectFocusedInteriorFaceIndexes(
  faceIndexes: number[],
  faces: FaceRecord[],
  vertices: Vertex3[],
  worldSpanX: number,
  worldSpanZ: number,
  classifications: InteriorFaceClassification[]
): Set<number> {
  if (!faceIndexes.length) {
    return new Set<number>();
  }

  const components = buildSubsetComponents(faceIndexes, faces, vertices, worldSpanX, worldSpanZ, classifications);
  if (components.length <= 1 || components.length > 256) {
    return new Set(faceIndexes);
  }

  const totalInteriorFaces = faceIndexes.length;
  const sorted = [...components].sort((left, right) => {
    const leftSupport = left.cameraSupportTotal / Math.max(left.faceCount, 1);
    const rightSupport = right.cameraSupportTotal / Math.max(right.faceCount, 1);
    const leftScore =
      left.faceCount * 1.2 +
      left.cameraVisibleFaces * 1.5 +
      left.volumeFaces * 1.15 +
      left.coverage * totalInteriorFaces * 0.08 +
      leftSupport * 120;
    const rightScore =
      right.faceCount * 1.2 +
      right.cameraVisibleFaces * 1.5 +
      right.volumeFaces * 1.15 +
      right.coverage * totalInteriorFaces * 0.08 +
      rightSupport * 120;
    return rightScore - leftScore;
  });

  const largestFaceCount = sorted[0]?.faceCount ?? totalInteriorFaces;
  const kept = new Set<number>();
  let keptFaces = 0;
  for (const [index, component] of sorted.entries()) {
    const faceShare = component.faceCount / Math.max(totalInteriorFaces, 1);
    const supportAverage = component.cameraSupportTotal / Math.max(component.faceCount, 1);
    const keep =
      index === 0 ||
      keptFaces / Math.max(totalInteriorFaces, 1) < 0.96 ||
      component.faceCount >= Math.max(600, Math.round(totalInteriorFaces * 0.025)) ||
      component.faceCount >= largestFaceCount * 0.08 ||
      (component.cameraVisibleFaces >= Math.max(120, Math.round(largestFaceCount * 0.02)) && supportAverage >= 0.75) ||
      (component.coverage >= 0.02 && faceShare >= 0.006);

    if (!keep) {
      continue;
    }

    component.faceIndexes.forEach((currentFaceIndex) => kept.add(currentFaceIndex));
    keptFaces += component.faceCount;
  }

  return kept.size ? kept : new Set(faceIndexes);
}

function keepComponent(component: ComponentStats, sceneType: SceneType, worldMin: Vertex3, worldMax: Vertex3, totalFaces: number, trimY: number): boolean {
  const sizeX = component.max.x - component.min.x;
  const sizeY = component.max.y - component.min.y;
  const sizeZ = component.max.z - component.min.z;
  const worldSizeX = worldMax.x - worldMin.x;
  const worldSizeY = worldMax.y - worldMin.y;
  const worldSizeZ = worldMax.z - worldMin.z;
  const maxComponentSpan = Math.max(sizeX, sizeY, sizeZ);
  const maxWorldSpan = Math.max(worldSizeX, worldSizeY, worldSizeZ, 1);

  // Object: aggressive filtering – remove small debris, keep only the subject
  if (sceneType === "object") {
    if (component.faceCount < Math.max(50, Math.round(totalFaces * 0.001)) && maxComponentSpan < maxWorldSpan * 0.15) {
      return false;
    }
    return true;
  }

  // Exterior: minimal filtering – preserve architectural details
  if (sceneType === "exterior") {
    if (component.faceCount < Math.max(12, Math.round(totalFaces * 0.0002)) && maxComponentSpan < maxWorldSpan * 0.08) {
      return false;
    }
    return true;
  }

  // Interior: preserve broad room surfaces; only remove isolated debris.
  if (component.faceCount < Math.max(12, Math.round(totalFaces * 0.00012)) && maxComponentSpan < maxWorldSpan * 0.08) {
    return false;
  }

  const wideEnough = sizeX >= worldSizeX * 0.35 && sizeZ >= worldSizeZ * 0.35;
  const flatEnough = sizeY <= Math.max(worldSizeY * 0.18, 0.24);
  const nearFloor = component.center.y <= worldMin.y + Math.max(worldSizeY * 0.16, 0.22);
  if (wideEnough && flatEnough && nearFloor && component.coverage >= 0.18) {
    return true;
  }

  if (component.max.y < trimY - Math.max(worldSizeY * 0.06, 0.08) && !(wideEnough && flatEnough && component.coverage >= 0.12)) {
    return false;
  }

  return true;
}

function shouldPreserveTexturedInteriorComponents(sceneType: SceneType, components: ComponentStats[], totalFaces: number): boolean {
  if (sceneType !== "interior") {
    return false;
  }

  // AliceVision can split a valid textured room into tens of thousands of UV islands.
  // In that case connectivity is no longer a reliable noise signal and removing
  // "small components" cuts pillars, floor patches and furniture out of the room.
  return components.length > Math.max(1000, Math.round(totalFaces * 0.015));
}

export async function prepareFaithfulMeshArtifact(
  sourceObjPath: string,
  destinationDir: string,
  sceneType: SceneType,
  options: PrepareFaithfulMeshOptions = {}
): Promise<FaithfulMeshArtifact> {
  const raw = await readFile(sourceObjPath, "utf8");
  const parsed = parseObj(raw);
  if (!parsed.faces.length || !parsed.vertices.length) {
    const fileName = basename(sourceObjPath);
    return {
      objPath: sourceObjPath,
      fileName,
      removedComponents: 0,
      removedFaces: 0,
      keptFaces: parsed.faces.length,
      referenceFrame: computeReferenceFrame(parsed.vertices),
      interiorVolumeStats: null
    };
  }

  const worldMin = parsed.vertices.reduce(
    (accumulator, point) => ({
      x: Math.min(accumulator.x, point.x),
      y: Math.min(accumulator.y, point.y),
      z: Math.min(accumulator.z, point.z)
    }),
    { x: Number.POSITIVE_INFINITY, y: Number.POSITIVE_INFINITY, z: Number.POSITIVE_INFINITY }
  );
  const worldMax = parsed.vertices.reduce(
    (accumulator, point) => ({
      x: Math.max(accumulator.x, point.x),
      y: Math.max(accumulator.y, point.y),
      z: Math.max(accumulator.z, point.z)
    }),
    { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY, z: Number.NEGATIVE_INFINITY }
  );
  const trimY = sceneType === "interior" ? estimateInteriorBaseTrimY(parsed.vertices.map((vertex) => vertex.y)) : worldMin.y;
  const faceAdjacency = new Map<number, number[]>();
  const vertexToFaces = new Map<number, number[]>();

  parsed.faces.forEach((face, faceIndex) => {
    face.vertices.forEach((ref) => {
      const list = vertexToFaces.get(ref.v) ?? [];
      list.push(faceIndex);
      vertexToFaces.set(ref.v, list);
    });
  });

  for (const faceIndexes of vertexToFaces.values()) {
    for (const faceIndex of faceIndexes) {
      const current = faceAdjacency.get(faceIndex) ?? [];
      for (const neighbor of faceIndexes) {
        if (neighbor !== faceIndex) {
          current.push(neighbor);
        }
      }
      faceAdjacency.set(faceIndex, current);
    }
  }

  const visited = new Set<number>();
  const components: ComponentStats[] = [];
  const worldSpanX = worldMax.x - worldMin.x;
  const worldSpanZ = worldMax.z - worldMin.z;

  for (let faceIndex = 0; faceIndex < parsed.faces.length; faceIndex += 1) {
    if (visited.has(faceIndex)) {
      continue;
    }

    const stack = [faceIndex];
    const faceIndexes: number[] = [];
    visited.add(faceIndex);

    while (stack.length) {
      const current = stack.pop()!;
      faceIndexes.push(current);
      for (const neighbor of faceAdjacency.get(current) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          stack.push(neighbor);
        }
      }
    }

    components.push(componentFromFaceIndexes(faceIndexes, parsed.faces, parsed.vertices, worldSpanX, worldSpanZ));
  }

  const keptFaceIndexes = new Set<number>();
  let removedComponents = 0;
  const preserveTexturedInteriorComponents = shouldPreserveTexturedInteriorComponents(
    sceneType,
    components,
    parsed.faces.length
  );

  for (const component of components) {
    if (
      preserveTexturedInteriorComponents ||
      keepComponent(component, sceneType, worldMin, worldMax, parsed.faces.length, trimY)
    ) {
      component.faceIndexes.forEach((faceIndex) => keptFaceIndexes.add(faceIndex));
    } else {
      removedComponents += 1;
    }
  }

  const keptFaces = parsed.faces.filter((_, index) => keptFaceIndexes.has(index));
  if (!keptFaces.length) {
    const fileName = basename(sourceObjPath);
    return {
      objPath: sourceObjPath,
      fileName,
      removedComponents: 0,
      removedFaces: 0,
      keptFaces: parsed.faces.length,
      referenceFrame: computeReferenceFrame(parsed.vertices),
      interiorVolumeStats: null
    };
  }

  const faithfulFileName = `${basename(sourceObjPath, extname(sourceObjPath))}-faithful.obj`;
  const faithfulObjPath = join(destinationDir, faithfulFileName);
  const faithfulMtlName = `${basename(faithfulFileName, extname(faithfulFileName))}.mtl`;
  const lines: string[] = [];
  const faithfulVertices = [...new Set(keptFaces.flatMap((face) => face.vertices.map((ref) => ref.v)))]
    .sort((left, right) => left - right)
    .map((index) => parsed.vertices[index - 1]!);
  const classificationReferenceFrame = computeReferenceFrame(faithfulVertices);
  const faithfulWorldMin = faithfulVertices.reduce(
    (accumulator, point) => ({
      x: Math.min(accumulator.x, point.x),
      y: Math.min(accumulator.y, point.y),
      z: Math.min(accumulator.z, point.z)
    }),
    { x: Number.POSITIVE_INFINITY, y: Number.POSITIVE_INFINITY, z: Number.POSITIVE_INFINITY }
  );
  const faithfulWorldMax = faithfulVertices.reduce(
    (accumulator, point) => ({
      x: Math.max(accumulator.x, point.x),
      y: Math.max(accumulator.y, point.y),
      z: Math.max(accumulator.z, point.z)
    }),
    { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY, z: Number.NEGATIVE_INFINITY }
  );
  const exteriorFaces = new Set<FaceRecord>();
  let interiorVolumeStats: InteriorVolumeStats | null = null;
  let interiorMaterialMap: Map<string | null, string> | null = null;
  let interiorClassifier: InteriorVolumeClassifier | null = null;
  let focusedInteriorFaceIndexes: Set<number> | null = null;

  if (sceneType === "interior") {
    const interiorMaterials = new Set<string | null>();
    const classifier = buildInteriorVolumeClassifier(
      options.cameraPoses,
      faithfulWorldMin,
      faithfulWorldMax,
      classificationReferenceFrame
    );
    interiorClassifier = classifier;
    const classifications: InteriorFaceClassification[] = [];

    for (const face of keptFaces) {
      const classification = classifyInteriorFace(face, parsed.vertices, classifier, faithfulWorldMin, faithfulWorldMax);
      classifications.push(classification);
      if (classification.kind === "exterior-shell") {
        exteriorFaces.add(face);
      } else {
        interiorMaterials.add(face.material);
      }
    }

    interiorVolumeStats = buildInteriorVolumeStats(classifier, classifications, keptFaces);
    const interiorFaceIndexes = classifications.flatMap((classification, index) =>
      classification.kind === "exterior-shell" ? [] : [index]
    );
    focusedInteriorFaceIndexes = selectFocusedInteriorFaceIndexes(
      interiorFaceIndexes,
      keptFaces,
      parsed.vertices,
      faithfulWorldMax.x - faithfulWorldMin.x,
      faithfulWorldMax.z - faithfulWorldMin.z,
      classifications
    );
    if (focusedInteriorFaceIndexes.size) {
      for (const [index, face] of keptFaces.entries()) {
        if (!focusedInteriorFaceIndexes.has(index) && !exteriorFaces.has(face)) {
          exteriorFaces.add(face);
        }
      }
    }
    interiorMaterialMap = buildPrefixedMaterialMap(interiorMaterials, "interior", "interior_default");
    await writeFaithfulInteriorMtl(sourceObjPath, destinationDir, faithfulMtlName, parsed.mtllibs, interiorMaterialMap);
    lines.push(`mtllib ${faithfulMtlName}`);
  } else {
    parsed.mtllibs.forEach((mtllib) => lines.push(`mtllib ${mtllib}`));
  }

  const facesToWrite = sceneType === "interior" ? keptFaces.filter((face) => !exteriorFaces.has(face)) : keptFaces;
  const outputFaces = facesToWrite.length ? facesToWrite : keptFaces;
  const usedVertices = new Set<number>();
  const usedTexCoords = new Set<number>();
  const usedNormals = new Set<number>();
  for (const face of outputFaces) {
    for (const ref of face.vertices) {
      usedVertices.add(ref.v);
      if (ref.vt) {
        usedTexCoords.add(ref.vt);
      }
      if (ref.vn) {
        usedNormals.add(ref.vn);
      }
    }
  }

  const sortedVertices = [...usedVertices].sort((left, right) => left - right);
  const sortedTexCoords = [...usedTexCoords].sort((left, right) => left - right);
  const sortedNormals = [...usedNormals].sort((left, right) => left - right);
  const vertexMap = new Map(sortedVertices.map((index, mapped) => [index, mapped + 1]));
  const texCoordMap = new Map(sortedTexCoords.map((index, mapped) => [index, mapped + 1]));
  const normalMap = new Map(sortedNormals.map((index, mapped) => [index, mapped + 1]));
  const publishedVertices = sortedVertices.map((index) => parsed.vertices[index - 1]!);
  const referenceFrame = computeReferenceFrame(publishedVertices);

  sortedVertices.forEach((index) => {
    const vertex = parsed.vertices[index - 1]!;
    lines.push(`v ${vertex.x} ${vertex.y} ${vertex.z}`);
  });
  sortedTexCoords.forEach((index) => lines.push(parsed.texCoords[index - 1]!));
  sortedNormals.forEach((index) => lines.push(parsed.normals[index - 1]!));

  let activeMaterial: string | null = null;
  const writeFace = (material: string | null, faceLine: string) => {
    if (material !== activeMaterial) {
      activeMaterial = material;
      if (activeMaterial) {
        lines.push(`usemtl ${activeMaterial}`);
      }
    }
    lines.push(`f ${faceLine}`);
  };

  for (const face of outputFaces) {
    if (sceneType === "interior" && interiorMaterialMap) {
      if (exteriorFaces.has(face)) {
        continue;
      }

      const material = interiorMaterialMap.get(face.material) ?? "interior_default";
      const reverseTowardCamera =
        interiorClassifier
          ? shouldReverseFaceTowardInteriorCamera(face, parsed.vertices, interiorClassifier)
          : false;
      writeFace(material, formatFaceReferences(face, vertexMap, texCoordMap, normalMap, reverseTowardCamera, false));
      continue;
    }

    writeFace(face.material, formatFaceReferences(face, vertexMap, texCoordMap, normalMap));
  }

  await writeFile(faithfulObjPath, `${lines.join("\n")}\n`, "utf8");

  return {
    objPath: faithfulObjPath,
    fileName: faithfulFileName,
    removedComponents,
    removedFaces: parsed.faces.length - keptFaces.length,
    keptFaces: outputFaces.length,
    referenceFrame,
    interiorVolumeStats
  };
}
