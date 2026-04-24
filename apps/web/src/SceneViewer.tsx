import { useEffect, useRef, useState } from "react";
import {
  ACESFilmicToneMapping,
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Box3,
  BoxGeometry,
  Color,
  DoubleSide,
  DirectionalLight,
  GridHelper,
  Group,
  HemisphereLight,
  FrontSide,
  MathUtils,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Plane,
  PerspectiveCamera,
  Points,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MTLLoader } from "three/examples/jsm/loaders/MTLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import type { JobManifest, MeshAsset, SceneType, StructuredSceneDocument } from "./types";

type RenderMode = "faithful" | "real" | "clean";

interface SceneViewerProps {
  manifest: JobManifest | null;
  title: string;
  sceneType: SceneType;
}

interface FootprintPoint {
  x: number;
  z: number;
}

interface AlignedPoint extends FootprintPoint {
  y: number;
}

interface Bounds2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface WallOpening {
  start: number;
  end: number;
  bottom: number;
  top: number;
}

interface QuantileBoundsOptions {
  lower: number;
  upper: number;
}

function disposeObject(object: Object3D | null): void {
  if (!object) {
    return;
  }

  object.traverse((child) => {
    if (!(child instanceof Mesh) && !(child instanceof Points)) {
      return;
    }

    child.geometry.dispose();
    const material = child.material;
    if (Array.isArray(material)) {
      material.forEach((item) => item.dispose());
    } else {
      material.dispose();
    }
  });
}

function fitCamera(camera: PerspectiveCamera, controls: OrbitControls, object: Object3D): void {
  const bounds = new Box3().setFromObject(object);
  const size = bounds.getSize(new Vector3());
  const center = bounds.getCenter(new Vector3());
  const maxSize = Math.max(size.x, size.y, size.z) || 1;
  const distance = maxSize / (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)));

  camera.position.set(center.x + distance * 1.2, center.y + distance * 0.8, center.z + distance * 1.2);
  camera.near = Math.max(maxSize / 500, 0.01);
  camera.far = maxSize * 100;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
  controls.update();
}

function fitInteriorCamera(camera: PerspectiveCamera, controls: OrbitControls, object: Object3D): void {
  const bounds = new Box3().setFromObject(object);
  const size = bounds.getSize(new Vector3());
  const center = bounds.getCenter(new Vector3());
  const maxSize = Math.max(size.x, size.y, size.z) || 1;
  const eyeHeight = bounds.min.y + size.y * 0.42;

  camera.position.set(center.x - size.x * 0.18, eyeHeight, center.z + size.z * 0.28);
  camera.near = Math.max(maxSize / 2000, 0.002);
  camera.far = maxSize * 100;
  camera.updateProjectionMatrix();
  controls.target.set(center.x, eyeHeight + size.y * 0.02, center.z - size.z * 0.22);
  controls.update();
}

function fitSceneCamera(
  camera: PerspectiveCamera,
  controls: OrbitControls,
  object: Object3D,
  mode: RenderMode,
  sceneType: SceneType
): void {
  if (mode === "faithful" && sceneType === "interior") {
    fitInteriorCamera(camera, controls, object);
    return;
  }

  fitCamera(camera, controls, object);
}

function setWireframe(object: Object3D | null, enabled: boolean): void {
  if (!object) {
    return;
  }

  object.traverse((child) => {
    if (!(child instanceof Mesh)) {
      return;
    }

    const material = child.material;
    if (Array.isArray(material)) {
      material.forEach((item) => {
        item.wireframe = enabled;
      });
      return;
    }

    material.wireframe = enabled;
  });
}

function prepareMaterials(group: Group): void {
  group.traverse((child) => {
    if (!(child instanceof Mesh)) {
      return;
    }

    const materials = Array.isArray(child.material) ? child.material : [child.material];
    materials.forEach((material) => {
      const materialName = material.name ?? "";
      material.side = materialName === "exterior_shell" ? DoubleSide : materialName.startsWith("interior_") ? FrontSide : DoubleSide;
      if ("map" in material && material.map) {
        material.map.colorSpace = SRGBColorSpace;
      }
      material.needsUpdate = true;
    });
  });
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

  const ratios = [0.12, 0.15, 0.18, 0.2, 0.22, 0.25, 0.28, 0.3, 0.32, 0.35, 0.38, 0.4, 0.42, 0.45, 0.48, 0.5, 0.52, 0.55];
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

function computeBounds2D(points: FootprintPoint[]): Bounds2D {
  return points.reduce(
    (accumulator, point) => ({
      minX: Math.min(accumulator.minX, point.x),
      maxX: Math.max(accumulator.maxX, point.x),
      minZ: Math.min(accumulator.minZ, point.z),
      maxZ: Math.max(accumulator.maxZ, point.z)
    }),
    {
      minX: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      minZ: Number.POSITIVE_INFINITY,
      maxZ: Number.NEGATIVE_INFINITY
    }
  );
}

function computeQuantileBounds2D(points: FootprintPoint[], { lower, upper }: QuantileBoundsOptions): Bounds2D {
  const xs = points.map((point) => point.x);
  const zs = points.map((point) => point.z);
  return {
    minX: quantile(xs, lower),
    maxX: quantile(xs, upper),
    minZ: quantile(zs, lower),
    maxZ: quantile(zs, upper)
  };
}

function mergeBounds2D(primary: Bounds2D, secondary: Bounds2D): Bounds2D {
  return {
    minX: Math.min(primary.minX, secondary.minX),
    maxX: Math.max(primary.maxX, secondary.maxX),
    minZ: Math.min(primary.minZ, secondary.minZ),
    maxZ: Math.max(primary.maxZ, secondary.maxZ)
  };
}

function hasFiniteBounds(bounds: Bounds2D): boolean {
  return (
    Number.isFinite(bounds.minX) &&
    Number.isFinite(bounds.maxX) &&
    Number.isFinite(bounds.minZ) &&
    Number.isFinite(bounds.maxZ)
  );
}

function computeOccupancyBounds2D(points: FootprintPoint[], roomSize: number): Bounds2D | null {
  if (points.length < 16) {
    return null;
  }

  const baseBounds = computeBounds2D(points);
  if (!hasFiniteBounds(baseBounds)) {
    return null;
  }

  const cellSize = Math.max(roomSize / 24, 0.12);
  const occupancy = new Map<string, number>();

  for (const point of points) {
    const cellX = Math.floor((point.x - baseBounds.minX) / cellSize);
    const cellZ = Math.floor((point.z - baseBounds.minZ) / cellSize);
    const key = `${cellX}:${cellZ}`;
    occupancy.set(key, (occupancy.get(key) ?? 0) + 1);
  }

  if (!occupancy.size) {
    return null;
  }

  const counts = [...occupancy.values()];
  const threshold = Math.max(2, quantile(counts, 0.35));
  const occupiedCorners: FootprintPoint[] = [];

  for (const [key, count] of occupancy.entries()) {
    if (count < threshold) {
      continue;
    }

    const [cellXRaw, cellZRaw] = key.split(":");
    const cellX = Number.parseInt(cellXRaw ?? "", 10);
    const cellZ = Number.parseInt(cellZRaw ?? "", 10);
    if (!Number.isFinite(cellX) || !Number.isFinite(cellZ)) {
      continue;
    }

    const x = baseBounds.minX + cellX * cellSize;
    const z = baseBounds.minZ + cellZ * cellSize;
    occupiedCorners.push(
      { x, z },
      { x: x + cellSize, z },
      { x, z: z + cellSize },
      { x: x + cellSize, z: z + cellSize }
    );
  }

  if (occupiedCorners.length < 4) {
    return null;
  }

  return computeBounds2D(occupiedCorners);
}

function buildFloorBoundsFromAlignedPoints(
  alignedPoints: AlignedPoint[],
  floorY: number,
  roomHeight: number,
  roomSize: number
): Bounds2D | null {
  const fullFootprint = alignedPoints.map((point) => ({ x: point.x, z: point.z }));
  const quantileBounds = computeQuantileBounds2D(fullFootprint, { lower: 0.008, upper: 0.992 });
  const floorBand = alignedPoints
    .filter((point) => point.y <= floorY + roomHeight * 0.22)
    .map((point) => ({ x: point.x, z: point.z }));

  let floorBounds = floorBand.length >= 16 ? computeBounds2D(floorBand) : quantileBounds;
  const occupancyBounds = computeOccupancyBounds2D(floorBand.length >= 16 ? floorBand : fullFootprint, roomSize);
  if (occupancyBounds) {
    floorBounds = mergeBounds2D(floorBounds, occupancyBounds);
  }
  floorBounds = mergeBounds2D(floorBounds, quantileBounds);
  floorBounds = clampBounds(floorBounds, Math.max(roomSize * 0.028, 0.16));
  return hasFiniteBounds(floorBounds) ? floorBounds : null;
}

function createRectangleFootprint(bounds: Bounds2D): FootprintPoint[] {
  return [
    { x: bounds.minX, z: bounds.minZ },
    { x: bounds.maxX, z: bounds.minZ },
    { x: bounds.maxX, z: bounds.maxZ },
    { x: bounds.minX, z: bounds.maxZ }
  ];
}

function cross(origin: FootprintPoint, a: FootprintPoint, b: FootprintPoint): number {
  return (a.x - origin.x) * (b.z - origin.z) - (a.z - origin.z) * (b.x - origin.x);
}

function convexHull(points: FootprintPoint[]): FootprintPoint[] {
  if (points.length <= 3) {
    return points;
  }

  const sorted = [...points].sort((left, right) => left.x - right.x || left.z - right.z);
  const lower: FootprintPoint[] = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, point) <= 0) {
      lower.pop();
    }
    lower.push(point);
  }

  const upper: FootprintPoint[] = [];
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const point = sorted[index]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, point) <= 0) {
      upper.pop();
    }
    upper.push(point);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function simplifyHull(points: FootprintPoint[], epsilon: number): FootprintPoint[] {
  if (points.length <= 4) {
    return points;
  }

  const filtered = points.filter((point, index) => {
    const previous = points[(index - 1 + points.length) % points.length]!;
    return Math.hypot(point.x - previous.x, point.z - previous.z) > epsilon;
  });

  if (filtered.length <= 4) {
    return filtered;
  }

  return filtered.filter((point, index) => {
    const previous = filtered[(index - 1 + filtered.length) % filtered.length]!;
    const next = filtered[(index + 1) % filtered.length]!;
    const turn = Math.abs(cross(previous, point, next));
    return turn > epsilon * epsilon * 0.35;
  });
}

function pointInPolygon(point: FootprintPoint, polygon: FootprintPoint[]): boolean {
  let inside = false;
  for (let current = 0, previous = polygon.length - 1; current < polygon.length; previous = current, current += 1) {
    const a = polygon[current]!;
    const b = polygon[previous]!;
    const intersects =
      (a.z > point.z) !== (b.z > point.z) &&
      point.x < ((b.x - a.x) * (point.z - a.z)) / ((b.z - a.z) || Number.EPSILON) + a.x;

    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

function extractVertices(group: Group): Vector3[] {
  const points: Vector3[] = [];
  group.updateWorldMatrix(true, true);

  group.traverse((child) => {
    if (!(child instanceof Mesh)) {
      return;
    }

    const position = child.geometry.getAttribute("position");
    if (!position) {
      return;
    }

    const step = Math.max(1, Math.floor(position.count / 9000));
    const vertex = new Vector3();
    for (let index = 0; index < position.count; index += step) {
      vertex.fromBufferAttribute(position, index).applyMatrix4(child.matrixWorld);
      points.push(vertex.clone());
    }
  });

  return points;
}

function estimateDominantAngle(points: Vector3[]): number {
  if (points.length < 4) {
    return 0;
  }

  const mean = points.reduce(
    (accumulator, point) => ({
      x: accumulator.x + point.x / points.length,
      z: accumulator.z + point.z / points.length
    }),
    { x: 0, z: 0 }
  );

  let xx = 0;
  let zz = 0;
  let xz = 0;
  for (const point of points) {
    const dx = point.x - mean.x;
    const dz = point.z - mean.z;
    xx += dx * dx;
    zz += dz * dz;
    xz += dx * dz;
  }

  const principalAngle = 0.5 * Math.atan2(2 * xz, xx - zz);
  const quarterTurn = Math.PI / 2;
  return principalAngle - Math.round(principalAngle / quarterTurn) * quarterTurn;
}

function rotatePoint(point: FootprintPoint, pivot: FootprintPoint, angle: number): FootprintPoint {
  const dx = point.x - pivot.x;
  const dz = point.z - pivot.z;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  return {
    x: pivot.x + dx * cosine - dz * sine,
    z: pivot.z + dx * sine + dz * cosine
  };
}

function alignPoint(point: Vector3, pivot: FootprintPoint, angle: number): AlignedPoint {
  const rotated = rotatePoint({ x: point.x, z: point.z }, pivot, -angle);
  return {
    x: rotated.x,
    y: point.y,
    z: rotated.z
  };
}

function clampBounds(bounds: Bounds2D, padding: number): Bounds2D {
  return {
    minX: bounds.minX - padding,
    maxX: bounds.maxX + padding,
    minZ: bounds.minZ - padding,
    maxZ: bounds.maxZ + padding
  };
}

function valuesInRange(points: AlignedPoint[], axis: "x" | "z", min: number, max: number): number[] {
  return points
    .map((point) => point[axis])
    .filter((value) => value >= min && value <= max);
}

function detectOpenings(
  points: AlignedPoint[],
  axis: "x" | "z",
  constant: number,
  spanMin: number,
  spanMax: number,
  floorY: number,
  wallHeight: number,
  tolerance: number
): WallOpening[] {
  const length = spanMax - spanMin;
  if (length < 1.8) {
    return [];
  }

  const candidates = points.filter((point) => {
    const distance = Math.abs(point[axis] - constant);
    if (distance > tolerance) {
      return false;
    }
    return point.y >= floorY + wallHeight * 0.05 && point.y <= floorY + wallHeight * 0.72;
  });

  const bins = Math.max(8, Math.round(length / 0.28));
  const counts = Array.from({ length: bins }, () => 0);
  const orthogonalAxis = axis === "x" ? "z" : "x";

  for (const point of candidates) {
    const projection = (point[orthogonalAxis] - spanMin) / Math.max(length, Number.EPSILON);
    const index = Math.min(bins - 1, Math.max(0, Math.floor(projection * bins)));
    counts[index] += 1;
  }

  const sparseThreshold = Math.max(2, quantile(counts, 0.22));
  const openings: WallOpening[] = [];
  let gapStart = -1;

  for (let index = 0; index <= bins; index += 1) {
    const count = index < bins ? counts[index]! : sparseThreshold + 1;
    const isGap = count <= sparseThreshold;

    if (isGap && gapStart < 0) {
      gapStart = index;
      continue;
    }

    if (!isGap && gapStart >= 0) {
      const start = spanMin + (gapStart / bins) * length;
      const end = spanMin + (index / bins) * length;
      const gapWidth = end - start;
      if (gapWidth >= 0.82 && gapWidth <= 1.8 && start > spanMin + 0.35 && end < spanMax - 0.35) {
        openings.push({
          start,
          end,
          bottom: floorY,
          top: floorY + Math.min(2.1, wallHeight * 0.74)
        });
      }
      gapStart = -1;
    }
  }

  return openings.slice(0, 2);
}

function createWallSection(
  from: FootprintPoint,
  to: FootprintPoint,
  floorY: number,
  wallHeight: number,
  wallThickness: number,
  material: MeshStandardMaterial
): Mesh | null {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const length = Math.hypot(dx, dz);
  if (length <= 0.01) {
    return null;
  }

  const wall = new Mesh(new BoxGeometry(length, wallHeight, wallThickness), material.clone());
  wall.position.set((from.x + to.x) / 2, floorY + wallHeight / 2, (from.z + to.z) / 2);
  wall.rotation.y = Math.atan2(dz, dx);
  return wall;
}

function createRectVolume(
  width: number,
  height: number,
  depth: number,
  material: MeshStandardMaterial
): Mesh {
  return new Mesh(new BoxGeometry(width, height, depth), material.clone());
}

function createWallWithOpenings(
  from: FootprintPoint,
  to: FootprintPoint,
  floorY: number,
  wallHeight: number,
  wallThickness: number,
  material: MeshStandardMaterial,
  openings: WallOpening[]
): Group {
  const group = new Group();
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const length = Math.hypot(dx, dz);
  if (length <= 0.01) {
    return group;
  }

  const direction = { x: dx / length, z: dz / length };
  const orderedOpenings = [...openings].sort((left, right) => left.start - right.start);
  let cursor = 0;

  const addSection = (sectionStart: number, sectionEnd: number, bottom: number, top: number) => {
    const sectionLength = sectionEnd - sectionStart;
    const sectionHeight = top - bottom;
    if (sectionLength <= 0.08 || sectionHeight <= 0.08) {
      return;
    }

    const startPoint = {
      x: from.x + direction.x * sectionStart,
      z: from.z + direction.z * sectionStart
    };
    const endPoint = {
      x: from.x + direction.x * sectionEnd,
      z: from.z + direction.z * sectionEnd
    };

    const wall = createWallSection(startPoint, endPoint, bottom, sectionHeight, wallThickness, material);
    if (wall) {
      group.add(wall);
    }
  };

  for (const opening of orderedOpenings) {
    addSection(cursor, opening.start, floorY, floorY + wallHeight);
    addSection(opening.start, opening.end, opening.top, floorY + wallHeight);
    cursor = opening.end;
  }

  addSection(cursor, length, floorY, floorY + wallHeight);
  return group;
}

function detectInteriorLines(
  points: AlignedPoint[],
  axis: "x" | "z",
  bounds: Bounds2D,
  floorY: number,
  wallHeight: number,
  roomSize: number,
  cellSize: number
): number[] {
  const candidates = points.filter((point) => point.y >= floorY + wallHeight * 0.12 && point.y <= floorY + wallHeight * 0.92);
  const min = axis === "x" ? bounds.minX : bounds.minZ;
  const max = axis === "x" ? bounds.maxX : bounds.maxZ;
  const bins = Math.max(10, Math.round((max - min) / Math.max(cellSize * 0.8, 0.22)));
  const counts = Array.from({ length: bins }, () => 0);

  for (const point of candidates) {
    const value = axis === "x" ? point.x : point.z;
    const index = Math.min(bins - 1, Math.max(0, Math.floor(((value - min) / Math.max(max - min, Number.EPSILON)) * bins)));
    counts[index] += 1;
  }

  const smoothed = counts.map((_, index) => {
    const left = counts[Math.max(0, index - 1)] ?? 0;
    const current = counts[index] ?? 0;
    const right = counts[Math.min(bins - 1, index + 1)] ?? 0;
    return left * 0.25 + current * 0.5 + right * 0.25;
  });

  const threshold = Math.max(5, quantile(smoothed, 0.72));
  const lines: number[] = [];
  const strengths: number[] = [];
  let start = -1;
  for (let index = 0; index <= bins; index += 1) {
    const count = index < bins ? smoothed[index]! : 0;
    if (count >= threshold && start < 0) {
      start = index;
      continue;
    }

    if (count < threshold && start >= 0) {
      const end = index - 1;
      const center = min + (((start + end + 1) / 2) / bins) * (max - min);
      const edgeInset = Math.max(roomSize * 0.12, 0.8);
      const distanceFromEdge = Math.min(center - min, max - center);
      if (distanceFromEdge > edgeInset) {
        lines.push(center);
        strengths.push(Math.max(...smoothed.slice(start, index), 0));
      }
      start = -1;
    }
  }

  return lines
    .map((line, index) => ({ line, strength: strengths[index] ?? 0 }))
    .sort((left, right) => right.strength - left.strength)
    .filter((entry, index, entries) => {
      return !entries.slice(0, index).some((other) => Math.abs(other.line - entry.line) < cellSize * 1.8);
    })
    .slice(0, 4)
    .map((entry) => entry.line);
}

function buildFeatureBlocks(
  points: AlignedPoint[],
  bounds: Bounds2D,
  floorY: number,
  roomHeight: number,
  roomSize: number
): Group {
  const blocks = new Group();
  const cellSize = Math.max(roomSize / 14, 0.28);
  const occupancy = new Map<string, { count: number; maxY: number }>();

  for (const point of points) {
    if (point.x <= bounds.minX || point.x >= bounds.maxX || point.z <= bounds.minZ || point.z >= bounds.maxZ) {
      continue;
    }
    if (point.y <= floorY + roomHeight * 0.12 || point.y >= floorY + roomHeight * 0.68) {
      continue;
    }

    const cellX = Math.floor((point.x - bounds.minX) / cellSize);
    const cellZ = Math.floor((point.z - bounds.minZ) / cellSize);
    const key = `${cellX}:${cellZ}`;
    const current = occupancy.get(key) ?? { count: 0, maxY: floorY };
    current.count += 1;
    current.maxY = Math.max(current.maxY, point.y);
    occupancy.set(key, current);
  }

  const material = new MeshStandardMaterial({
    color: "#6f9d9b",
    roughness: 0.92,
    metalness: 0.03,
    transparent: true,
    opacity: 0.95
  });

  for (const [key, cell] of occupancy.entries()) {
    const height = cell.maxY - floorY;
    if (cell.count < 12 || height < roomHeight * 0.08 || height > roomHeight * 0.52) {
      continue;
    }

    const [cellX, cellZ] = key.split(":").map((value) => Number.parseInt(value, 10));
    const centerX = bounds.minX + (cellX + 0.5) * cellSize;
    const centerZ = bounds.minZ + (cellZ + 0.5) * cellSize;
    if (centerX <= bounds.minX + cellSize || centerX >= bounds.maxX - cellSize) {
      continue;
    }
    if (centerZ <= bounds.minZ + cellSize || centerZ >= bounds.maxZ - cellSize) {
      continue;
    }

    if (cell.count < 34) {
      continue;
    }

    const block = new Mesh(new BoxGeometry(cellSize * 0.96, height, cellSize * 0.96), material.clone());
    block.position.set(centerX, floorY + height / 2, centerZ);
    blocks.add(block);
  }

  return blocks;
}

function buildCleanInteriorProxy(source: Group): Group | null {
  const points = extractVertices(source);
  if (points.length < 100) {
    return null;
  }

  const bounds3d = new Box3().setFromPoints(points);
  const center = bounds3d.getCenter(new Vector3());
  const dominantAngle = estimateDominantAngle(points);
  const pivot = { x: center.x, z: center.z };
  const alignedPoints = points.map((point) => alignPoint(point, pivot, dominantAngle));
  const alignedBounds = computeBounds2D(alignedPoints);
  const sizeX = alignedBounds.maxX - alignedBounds.minX;
  const sizeZ = alignedBounds.maxZ - alignedBounds.minZ;
  const roomSize = Math.max(sizeX, sizeZ);

  const yValues = alignedPoints.map((point) => point.y);
  const floorY = quantile(yValues, 0.08);
  const ceilingY = quantile(yValues, 0.92);
  const roomHeight = Math.max(ceilingY - floorY, (bounds3d.max.y - bounds3d.min.y) * 0.42, 1);
  const floorBounds = buildFloorBoundsFromAlignedPoints(alignedPoints, floorY, roomHeight, roomSize);
  if (!floorBounds) {
    return null;
  }

  const proxy = new Group();
  proxy.name = "cleanInteriorProxy";
  const footprint = createRectangleFootprint(floorBounds);
  const floorThickness = Math.min(0.24, Math.max(0.12, roomHeight * 0.06));
  const roomWidth = floorBounds.maxX - floorBounds.minX;
  const roomDepth = floorBounds.maxZ - floorBounds.minZ;

  const floor = createRectVolume(
    roomWidth,
    floorThickness,
    roomDepth,
    new MeshStandardMaterial({
      color: "#d8d4c8",
      roughness: 0.98,
      metalness: 0.02
    })
  );
  floor.position.set((floorBounds.minX + floorBounds.maxX) / 2, floorY + 0.015 - floorThickness / 2, (floorBounds.minZ + floorBounds.maxZ) / 2);
  proxy.add(floor);

  const grid = new GridHelper(roomSize * 1.08, Math.max(14, Math.round(roomSize * 3)), "#6f9e98", "#334744");
  grid.position.y = floorY + 0.03;
  proxy.add(grid);

  const wallMaterial = new MeshStandardMaterial({
    color: "#505254",
    roughness: 0.95,
    metalness: 0.02,
    side: DoubleSide
  });

  const wallHeight = Math.max(roomHeight * 0.86, 1.95);
  const wallThickness = Math.max(roomSize * 0.018, 0.12);
  const ceilingBottomY = floorY + wallHeight - floorThickness * 0.72;
  const ceilingMaterial = new MeshStandardMaterial({
    color: "#7b7d7d",
    roughness: 0.94,
    metalness: 0.02,
    transparent: true,
    opacity: 0.92
  });

  const backCeiling = createRectVolume(roomWidth, floorThickness, roomDepth * 0.5, ceilingMaterial);
  backCeiling.position.set(
    (floorBounds.minX + floorBounds.maxX) / 2,
    ceilingBottomY + floorThickness / 2,
    floorBounds.minZ + roomDepth * 0.28
  );
  proxy.add(backCeiling);

  const sideCeiling = createRectVolume(roomWidth * 0.36, floorThickness, roomDepth * 0.36, ceilingMaterial);
  sideCeiling.position.set(
    floorBounds.minX + roomWidth * 0.18,
    ceilingBottomY + floorThickness / 2,
    floorBounds.maxZ - roomDepth * 0.18
  );
  proxy.add(sideCeiling);

  for (let index = 0; index < footprint.length; index += 1) {
    const current = footprint[index]!;
    const next = footprint[(index + 1) % footprint.length]!;
    const axis = Math.abs(next.x - current.x) < Math.abs(next.z - current.z) ? "x" : "z";
    const constant = axis === "x" ? current.x : current.z;
    const spanMin = axis === "x" ? Math.min(current.z, next.z) : Math.min(current.x, next.x);
    const spanMax = axis === "x" ? Math.max(current.z, next.z) : Math.max(current.x, next.x);
    const midpointX = (current.x + next.x) / 2;
    const midpointZ = (current.z + next.z) / 2;
    const cameraFacingEdge =
      midpointX >= floorBounds.maxX - wallThickness * 1.4 || midpointZ >= floorBounds.maxZ - wallThickness * 1.4;
    const exposedWallHeight = cameraFacingEdge ? wallHeight * 0.62 : wallHeight;
    const openings = detectOpenings(
      alignedPoints,
      axis,
      constant,
      spanMin,
      spanMax,
      floorY,
      exposedWallHeight,
      wallThickness * 2.4
    );
    proxy.add(createWallWithOpenings(current, next, floorY, exposedWallHeight, wallThickness, wallMaterial, openings));
  }

  const interiorCellSize = Math.max(roomSize / 18, 0.4);
  const xLines = detectInteriorLines(alignedPoints, "x", floorBounds, floorY, wallHeight, roomSize, interiorCellSize);
  const zLines = detectInteriorLines(alignedPoints, "z", floorBounds, floorY, wallHeight, roomSize, interiorCellSize);

  for (const xLine of xLines) {
    const supporting = alignedPoints.filter((point) => Math.abs(point.x - xLine) <= interiorCellSize * 0.7);
    const zValues = valuesInRange(supporting, "z", floorBounds.minZ, floorBounds.maxZ);
    if (zValues.length < 12) {
      continue;
    }
    const minZ = quantile(zValues, 0.08);
    const maxZ = quantile(zValues, 0.92);
    const openings = detectOpenings(alignedPoints, "x", xLine, minZ, maxZ, floorY, wallHeight * 0.95, wallThickness * 1.7);
    proxy.add(
      createWallWithOpenings(
        { x: xLine, z: minZ },
        { x: xLine, z: maxZ },
        floorY,
        wallHeight * 0.95,
        wallThickness * 0.8,
        wallMaterial,
        openings
      )
    );
  }

  for (const zLine of zLines) {
    const supporting = alignedPoints.filter((point) => Math.abs(point.z - zLine) <= interiorCellSize * 0.7);
    const xValues = valuesInRange(supporting, "x", floorBounds.minX, floorBounds.maxX);
    if (xValues.length < 12) {
      continue;
    }
    const minX = quantile(xValues, 0.08);
    const maxX = quantile(xValues, 0.92);
    const openings = detectOpenings(alignedPoints, "z", zLine, minX, maxX, floorY, wallHeight * 0.95, wallThickness * 1.7);
    proxy.add(
      createWallWithOpenings(
        { x: minX, z: zLine },
        { x: maxX, z: zLine },
        floorY,
        wallHeight * 0.95,
        wallThickness * 0.8,
        wallMaterial,
        openings
      )
    );
  }

  const blocks = buildFeatureBlocks(alignedPoints, floorBounds, floorY, roomHeight, roomSize);
  proxy.add(blocks);
  return proxy;
}

function buildStructuredScene(document: StructuredSceneDocument): Group {
  const group = new Group();
  group.name = "structuredInteriorScene";

  const wallMaterial = new MeshStandardMaterial({
    color: "#505254",
    roughness: 0.95,
    metalness: 0.02,
    side: DoubleSide
  });
  const blockMaterial = new MeshStandardMaterial({
    color: "#6f9d9b",
    roughness: 0.92,
    metalness: 0.03,
    transparent: true,
    opacity: 0.95
  });
  const ceilingMaterial = new MeshStandardMaterial({
    color: "#7b7d7d",
    roughness: 0.94,
    metalness: 0.02,
    transparent: true,
    opacity: 0.92
  });

  let roomSize = document.stats.roomSize;
  let floorY = document.stats.floorY;

  for (const node of document.nodes) {
    if (node.type === "floor") {
      const thickness = node.thickness ?? 0.14;
      const floor = createRectVolume(
        node.width,
        thickness,
        node.depth,
        new MeshStandardMaterial({
          color: "#d8d4c8",
          roughness: 0.98,
          metalness: 0.02
        })
      );
      floor.position.set(node.x, node.y - thickness / 2, node.z);
      group.add(floor);
      roomSize = Math.max(roomSize, node.width, node.depth);
      floorY = node.y;
      continue;
    }

    if (node.type === "ceiling") {
      const ceiling = createRectVolume(node.width, node.height, node.depth, ceilingMaterial);
      ceiling.position.set(node.x, node.y + node.height / 2, node.z);
      group.add(ceiling);
      roomSize = Math.max(roomSize, node.width, node.depth);
      continue;
    }

    if (node.type === "wall") {
      group.add(
        createWallWithOpenings(node.from, node.to, node.bottom, node.height, node.thickness, wallMaterial, node.openings)
      );
      continue;
    }

    const block = new Mesh(new BoxGeometry(node.width, node.height, node.depth), blockMaterial.clone());
    block.position.set(node.x, node.y + node.height / 2, node.z);
    group.add(block);
  }

  const grid = new GridHelper(roomSize * 1.08, document.stats.gridDivisions, "#6f9e98", "#334744");
  grid.position.y = floorY + 0.03;
  group.add(grid);
  return group;
}

function createFaithfulMaterial(sourceMaterial: MeshStandardMaterial): MeshStandardMaterial {
  const materialName = sourceMaterial.name ?? "";
  const singleSidedShell =
    materialName === "exterior_shell" ||
    materialName === "interior_default" ||
    materialName.startsWith("interior_shell_") ||
    materialName.startsWith("interior_material_");
  const faithfulMaterial = new MeshStandardMaterial({
    color: sourceMaterial.color?.clone?.() ?? new Color("#d8d4c8"),
    map: sourceMaterial.map ?? null,
    normalMap: sourceMaterial.normalMap ?? null,
    alphaMap: sourceMaterial.alphaMap ?? null,
    transparent: Boolean(sourceMaterial.transparent),
    opacity: sourceMaterial.opacity ?? 1,
    alphaTest: sourceMaterial.alphaTest ?? 0,
    roughness: 0.88,
    metalness: 0.02,
    side: singleSidedShell ? FrontSide : DoubleSide
  });
  faithfulMaterial.name = materialName;

  if (faithfulMaterial.map) {
    faithfulMaterial.map.colorSpace = SRGBColorSpace;
  }

  faithfulMaterial.needsUpdate = true;
  return faithfulMaterial;
}

function filterInteriorBaseGeometry(
  geometry: BufferGeometry,
  transform: Object3D,
  worldBounds: Box3,
  worldSize: Vector3,
  baseCutoffY: number
): BufferGeometry | null {
  const sourceGeometry = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  const position = sourceGeometry.getAttribute("position");
  if (!position || position.count < 3) {
    return sourceGeometry;
  }

  const normal = sourceGeometry.getAttribute("normal");
  const uv = sourceGeometry.getAttribute("uv");
  const color = sourceGeometry.getAttribute("color");
  const positionData: number[] = [];
  const normalData: number[] = [];
  const uvData: number[] = [];
  const colorData: number[] = [];
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const ab = new Vector3();
  const ac = new Vector3();
  const triangleNormal = new Vector3();

  let keptTriangles = 0;

  for (let index = 0; index < position.count; index += 3) {
    a.fromBufferAttribute(position, index).applyMatrix4(transform.matrixWorld);
    b.fromBufferAttribute(position, index + 1).applyMatrix4(transform.matrixWorld);
    c.fromBufferAttribute(position, index + 2).applyMatrix4(transform.matrixWorld);

    const triangleMinY = Math.min(a.y, b.y, c.y);
    const triangleMaxY = Math.max(a.y, b.y, c.y);
    const triangleHeight = triangleMaxY - triangleMinY;
    const centroidX = (a.x + b.x + c.x) / 3;
    const centroidZ = (a.z + b.z + c.z) / 3;
    const footprintInsetX = worldSize.x * 0.04;
    const footprintInsetZ = worldSize.z * 0.04;
    const withinCentralFootprint =
      centroidX >= worldBounds.min.x - footprintInsetX &&
      centroidX <= worldBounds.max.x + footprintInsetX &&
      centroidZ >= worldBounds.min.z - footprintInsetZ &&
      centroidZ <= worldBounds.max.z + footprintInsetZ;

    ab.subVectors(b, a);
    ac.subVectors(c, a);
    triangleNormal.crossVectors(ab, ac);
    const area = triangleNormal.length() * 0.5;
    if (area <= Number.EPSILON) {
      continue;
    }

    triangleNormal.normalize();
    const lowBandTriangle = triangleMaxY <= baseCutoffY;
    const horizontalTriangle = Math.abs(triangleNormal.y) >= 0.9;
    const thinVerticalTriangle = Math.abs(triangleNormal.y) <= 0.22 && triangleHeight <= Math.max(worldSize.y * 0.1, 0.16);
    if (withinCentralFootprint && lowBandTriangle && (horizontalTriangle || thinVerticalTriangle)) {
      continue;
    }

    for (let vertexOffset = 0; vertexOffset < 3; vertexOffset += 1) {
      positionData.push(
        position.getX(index + vertexOffset),
        position.getY(index + vertexOffset),
        position.getZ(index + vertexOffset)
      );

      if (normal) {
        normalData.push(
          normal.getX(index + vertexOffset),
          normal.getY(index + vertexOffset),
          normal.getZ(index + vertexOffset)
        );
      }

      if (uv) {
        uvData.push(uv.getX(index + vertexOffset), uv.getY(index + vertexOffset));
      }

      if (color) {
        colorData.push(
          color.getX(index + vertexOffset),
          color.getY(index + vertexOffset),
          color.getZ(index + vertexOffset)
        );
      }
    }

    keptTriangles += 1;
  }

  if (!keptTriangles) {
    sourceGeometry.dispose();
    return null;
  }

  const filtered = new BufferGeometry();
  filtered.setAttribute("position", new BufferAttribute(new Float32Array(positionData), 3));
  if (normal && normalData.length) {
    filtered.setAttribute("normal", new BufferAttribute(new Float32Array(normalData), 3));
  } else {
    filtered.computeVertexNormals();
  }
  if (uv && uvData.length) {
    filtered.setAttribute("uv", new BufferAttribute(new Float32Array(uvData), 2));
  }
  if (color && colorData.length) {
    filtered.setAttribute("color", new BufferAttribute(new Float32Array(colorData), 3));
  }

  sourceGeometry.dispose();
  return filtered;
}

function createFaithfulSupportGuide(source: Group): Group | null {
  const points = extractVertices(source);
  if (points.length < 100) {
    return null;
  }

  const bounds3d = new Box3().setFromPoints(points);
  const center = bounds3d.getCenter(new Vector3());
  const dominantAngle = estimateDominantAngle(points);
  const pivot = { x: center.x, z: center.z };
  const alignedPoints = points.map((point) => alignPoint(point, pivot, dominantAngle));
  const alignedBounds = computeBounds2D(alignedPoints);
  if (!hasFiniteBounds(alignedBounds)) {
    return null;
  }

  const roomSize = Math.max(alignedBounds.maxX - alignedBounds.minX, alignedBounds.maxZ - alignedBounds.minZ);
  const yValues = alignedPoints.map((point) => point.y);
  const floorY = quantile(yValues, 0.08);
  const ceilingY = quantile(yValues, 0.92);
  const roomHeight = Math.max(ceilingY - floorY, (bounds3d.max.y - bounds3d.min.y) * 0.42, 1);
  const floorBounds = buildFloorBoundsFromAlignedPoints(alignedPoints, floorY, roomHeight, roomSize);
  if (!floorBounds) {
    return null;
  }

  const guide = new Group();
  guide.name = "faithfulSupportGuide";

  const supportThickness = Math.min(0.03, Math.max(0.012, roomHeight * 0.008));
  const support = createRectVolume(
    (floorBounds.maxX - floorBounds.minX) * 0.98,
    supportThickness,
    (floorBounds.maxZ - floorBounds.minZ) * 0.98,
    new MeshStandardMaterial({
      color: "#60706d",
      roughness: 1,
      metalness: 0,
      transparent: true,
      opacity: 0.12,
      depthWrite: false
    })
  );
  support.position.set(
    (floorBounds.minX + floorBounds.maxX) / 2,
    floorY - supportThickness / 2 - 0.01,
    (floorBounds.minZ + floorBounds.maxZ) / 2
  );
  guide.add(support);

  const grid = new GridHelper(roomSize * 1.02, Math.max(10, Math.round(roomSize * 3)), "#5e7470", "#2a3735");
  grid.position.y = floorY - 0.002;
  const gridMaterials = Array.isArray(grid.material) ? grid.material : [grid.material];
  gridMaterials.forEach((material) => {
    material.transparent = true;
    material.opacity = 0.34;
    material.depthWrite = false;
  });
  guide.add(grid);

  return guide;
}

function buildFaithfulTexturedMesh(source: Group, sceneType: SceneType): Group {
  const faithful = source.clone(true);
  faithful.name = "faithfulTexturedMesh";
  prepareMaterials(faithful);
  if (sceneType === "interior") {
    const supportGuide = createFaithfulSupportGuide(faithful);
    if (supportGuide) {
      faithful.add(supportGuide);
    }
  }
  return faithful;
}

function resolveActiveObject(
  mode: RenderMode,
  faithful: Object3D | null,
  original: Object3D | null,
  clean: Object3D | null
): Object3D | null {
  if (mode === "faithful" && faithful) {
    return faithful;
  }

  if (mode === "clean" && clean) {
    return clean;
  }

  return original ?? faithful ?? clean;
}

function syncScenePresentation(
  mode: RenderMode,
  wireframeEnabled: boolean,
  faithful: Object3D | null,
  original: Object3D | null,
  clean: Object3D | null
): Object3D | null {
  if (faithful) {
    faithful.visible = mode === "faithful";
  }

  if (clean) {
    clean.visible = mode === "clean";
  }

  if (original) {
    original.visible =
      mode === "real" ||
      (mode === "faithful" && !faithful) ||
      (mode === "clean" && !clean) ||
      (!faithful && !clean);
  }

  setWireframe(faithful, wireframeEnabled);
  setWireframe(original, wireframeEnabled);
  setWireframe(clean, wireframeEnabled);

  return resolveActiveObject(mode, faithful, original, clean);
}

async function loadMeshAsset(asset: MeshAsset): Promise<Group> {
  if (asset.glbUrl) {
    try {
      const gltf = await new GLTFLoader().loadAsync(asset.glbUrl);
      const group = new Group();
      group.name = "meshAssetGlb";
      group.add(gltf.scene);
      prepareMaterials(group);
      return group;
    } catch {
      // Fall back to OBJ/MTL for legacy assets or conversion failures.
    }
  }

  const objLoader = new OBJLoader();
  if (asset.mtlUrl) {
    const materials = await new MTLLoader().loadAsync(asset.mtlUrl);
    materials.preload();
    objLoader.setMaterials(materials);
  }

  const object = await objLoader.loadAsync(asset.objUrl);
  prepareMaterials(object);
  return object;
}

export default function SceneViewer({ manifest, title, sceneType }: SceneViewerProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<WebGLRenderer | null>(null);
  const sceneRef = useRef<Scene | null>(null);
  const cameraRef = useRef<PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const faithfulObjectRef = useRef<Group | null>(null);
  const originalObjectRef = useRef<Group | null>(null);
  const cleanObjectRef = useRef<Group | null>(null);
  const renderModeRef = useRef<RenderMode>("faithful");
  const wireframeRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wireframe, setWireframeEnabled] = useState(false);
  const [renderMode, setRenderMode] = useState<RenderMode>("faithful");
  const [faithfulModeAvailable, setFaithfulModeAvailable] = useState(false);
  const [cleanModeAvailable, setCleanModeAvailable] = useState(false);

  useEffect(() => {
    renderModeRef.current = renderMode;
  }, [renderMode]);

  useEffect(() => {
    wireframeRef.current = wireframe;
  }, [wireframe]);

  useEffect(() => {
    const container = canvasHostRef.current;
    if (!container) {
      return;
    }

    const scene = new Scene();
    scene.background = new Color("#0d1416");

    const camera = new PerspectiveCamera(50, container.clientWidth / Math.max(container.clientHeight, 1), 0.1, 1000);
    camera.position.set(4, 3, 6);

    const renderer = new WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, Math.max(container.clientHeight, 320));
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.2;
    renderer.localClippingEnabled = true;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    scene.add(new AmbientLight("#f5ecd8", 2));
    scene.add(new HemisphereLight("#eef6ff", "#2f3b36", 1.8));
    const keyLight = new DirectionalLight("#ffffff", 2.4);
    keyLight.position.set(6, 10, 6);
    scene.add(keyLight);
    const fillLight = new DirectionalLight("#8fd5d1", 1.4);
    fillLight.position.set(-8, 3, -4);
    scene.add(fillLight);

    container.replaceChildren(renderer.domElement);

    let frame = 0;
    const animate = () => {
      frame = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const resize = () => {
      if (!canvasHostRef.current || !rendererRef.current || !cameraRef.current) {
        return;
      }

      const width = canvasHostRef.current.clientWidth;
      const height = Math.max(canvasHostRef.current.clientHeight, 320);
      rendererRef.current.setSize(width, height);
      cameraRef.current.aspect = width / height;
      cameraRef.current.updateProjectionMatrix();
    };

    window.addEventListener("resize", resize);

    rendererRef.current = renderer;
    sceneRef.current = scene;
    cameraRef.current = camera;
    controlsRef.current = controls;

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
      disposeObject(faithfulObjectRef.current);
      disposeObject(originalObjectRef.current);
      disposeObject(cleanObjectRef.current);
      controls.dispose();
      renderer.dispose();
      container.replaceChildren();
    };
  }, []);

  const faithfulMeshAsset =
    manifest?.faithfulAsset.type === "mesh"
      ? manifest.faithfulAsset
      : manifest?.faithfulAsset.fallbackMesh ?? null;
  const faithfulViewerUrl = manifest?.faithfulAsset.type === "splat" ? manifest.faithfulAsset.viewerUrl : null;
  const realMeshAsset = manifest?.realAsset ?? null;
  const structuredSceneUrl = manifest?.cleanAsset.structuredSceneUrl ?? manifest?.structuredSceneUrl ?? null;
  const faithfulLabel = manifest?.publishMode === "final" ? "Reconstrucao fiel" : "Malha best-effort";
  const faithfulSubtitle =
    manifest?.publishMode === "final"
      ? "Reconstrucao fotografica texturizada, com ruido visual reduzido."
      : "Resultado parcial: a malha nao fechou o interior com qualidade final.";
  useEffect(() => {
    setRenderMode("faithful");
  }, [faithfulMeshAsset?.objUrl, sceneType]);

  useEffect(() => {
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!scene || !camera || !controls) {
      return;
    }

    if (faithfulObjectRef.current) {
      scene.remove(faithfulObjectRef.current);
      disposeObject(faithfulObjectRef.current);
      faithfulObjectRef.current = null;
    }

    if (originalObjectRef.current) {
      scene.remove(originalObjectRef.current);
      disposeObject(originalObjectRef.current);
      originalObjectRef.current = null;
    }

    if (cleanObjectRef.current) {
      scene.remove(cleanObjectRef.current);
      disposeObject(cleanObjectRef.current);
      cleanObjectRef.current = null;
    }

    setFaithfulModeAvailable(false);
    setCleanModeAvailable(false);

    if (!faithfulMeshAsset && !realMeshAsset) {
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        let faithfulSource: Group | null = null;
        let faithfulLoadError: string | null = null;
        if (faithfulMeshAsset) {
          try {
            faithfulSource = await loadMeshAsset(faithfulMeshAsset);
          } catch (assetError) {
            faithfulLoadError = assetError instanceof Error ? assetError.message : "Falha ao carregar a reconstrucao fiel.";
          }
        }

        if (cancelled) {
          disposeObject(faithfulSource);
          return;
        }

        if (faithfulSource) {
          const faithful = buildFaithfulTexturedMesh(faithfulSource, sceneType);
          scene.add(faithful);
          faithfulObjectRef.current = faithful;
          setFaithfulModeAvailable(true);
        }

        const realSource =
          realMeshAsset && (!faithfulMeshAsset || realMeshAsset.objUrl !== faithfulMeshAsset.objUrl || !faithfulSource)
            ? await loadMeshAsset(realMeshAsset)
            : faithfulSource
              ? faithfulSource.clone(true)
              : null;

        if (realSource) {
          scene.add(realSource);
          originalObjectRef.current = realSource;
        }

        let activeGroup: Object3D | null = faithfulObjectRef.current ?? originalObjectRef.current;
        if (sceneType === "interior") {
          let clean: Group | null = null;
          if (structuredSceneUrl) {
            try {
              const structuredResponse = await fetch(structuredSceneUrl);
              if (structuredResponse.ok) {
                const structuredDocument = (await structuredResponse.json()) as StructuredSceneDocument;
                clean = buildStructuredScene(structuredDocument);
              }
            } catch {
              clean = null;
            }
          }

          if (!clean) {
            clean = originalObjectRef.current ? buildCleanInteriorProxy(originalObjectRef.current) : null;
          }

          if (clean) {
            scene.add(clean);
            cleanObjectRef.current = clean;
            setCleanModeAvailable(true);
          }
        }

        activeGroup = syncScenePresentation(
          faithfulObjectRef.current ? renderModeRef.current : "real",
          wireframeRef.current,
          faithfulObjectRef.current,
          originalObjectRef.current,
          cleanObjectRef.current
        );
        if (!faithfulObjectRef.current && originalObjectRef.current) {
          setRenderMode("real");
        }
        if (faithfulLoadError && originalObjectRef.current) {
          setError(`Reconstrucao fiel indisponivel; exibindo reconstrucao real. ${faithfulLoadError}`);
        }
        if (activeGroup) {
          fitSceneCamera(camera, controls, activeGroup, faithfulObjectRef.current ? renderModeRef.current : "real", sceneType);
        }
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : "Falha ao carregar o modelo.");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [faithfulMeshAsset?.objUrl, faithfulMeshAsset?.mtlUrl, realMeshAsset?.objUrl, realMeshAsset?.mtlUrl, structuredSceneUrl, sceneType]);

  useEffect(() => {
    const faithful = faithfulObjectRef.current;
    const original = originalObjectRef.current;
    const clean = cleanObjectRef.current;
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    const active = syncScenePresentation(renderMode, wireframe, faithful, original, clean);
    if (camera && controls && active) {
      fitSceneCamera(camera, controls, active, renderMode, sceneType);
    }
  }, [renderMode, wireframe, sceneType]);

  const exportGlb = async () => {
    const source =
      renderMode === "clean" && cleanObjectRef.current
        ? cleanObjectRef.current
        : renderMode === "faithful" && faithfulObjectRef.current
          ? faithfulObjectRef.current
          : originalObjectRef.current;
    if (!source) {
      return;
    }

    const exporter = new GLTFExporter();
    const cloned = source.clone(true);
    const data = await new Promise<ArrayBuffer>((resolve, reject) => {
      exporter.parse(
        cloned,
        (result) => {
          if (result instanceof ArrayBuffer) {
            resolve(result);
            return;
          }

          const text = JSON.stringify(result);
          resolve(new TextEncoder().encode(text).buffer);
        },
        (exportError) => reject(exportError),
        { binary: true }
      );
    });

    const blob = new Blob([data], { type: "model/gltf-binary" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${title || "modelo"}.glb`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const resetCamera = () => {
    const target =
      renderMode === "clean" && cleanObjectRef.current
        ? cleanObjectRef.current
        : renderMode === "faithful" && faithfulObjectRef.current
          ? faithfulObjectRef.current
        : originalObjectRef.current;
    if (cameraRef.current && controlsRef.current && target) {
      fitSceneCamera(cameraRef.current, controlsRef.current, target, renderMode, sceneType);
    }
  };

  const toggleFullscreen = async () => {
    if (!stageRef.current) {
      return;
    }

    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await stageRef.current.requestFullscreen();
    }
  };

  return (
    <section className="viewer-card">
      <div className="viewer-toolbar">
        <div className="viewer-copy">
          <p className="eyebrow">Visualizacao 3D</p>
          <h3>{title}</h3>
          {(sceneType === "interior" || faithfulModeAvailable) && (
            <small className="viewer-subtitle">
              {renderMode === "faithful"
                ? faithfulSubtitle
                : renderMode === "clean"
                  ? "Modo arquitetonico limpo, derivado da malha fotografada."
                  : "Reconstrucao fotografica original do ambiente."}
            </small>
          )}
        </div>
        <div className="viewer-actions">
          {faithfulModeAvailable && (
            <button
              type="button"
              className={renderMode === "faithful" ? "viewer-mode-active" : undefined}
              onClick={() => setRenderMode("faithful")}
              disabled={!manifest}
            >
              {faithfulLabel}
            </button>
          )}
          {sceneType === "interior" && cleanModeAvailable && (
            <>
              <button
                type="button"
                className={renderMode === "clean" ? "viewer-mode-active" : undefined}
                onClick={() => setRenderMode("clean")}
                disabled={!manifest}
              >
                Layout limpo
              </button>
              <button
                type="button"
                className={renderMode === "real" ? "viewer-mode-active" : undefined}
                onClick={() => setRenderMode("real")}
                disabled={!manifest}
              >
                Reconstrucao real
              </button>
            </>
          )}
          <button type="button" onClick={() => setWireframeEnabled((value) => !value)} disabled={!manifest}>
            {wireframe ? "Textura" : "Wireframe"}
          </button>
          <button type="button" onClick={resetCamera} disabled={!manifest}>
            Reset camera
          </button>
          <button type="button" onClick={toggleFullscreen} disabled={!manifest}>
            Tela cheia
          </button>
          <button type="button" onClick={() => void exportGlb()} disabled={!manifest}>
            Exportar GLB
          </button>
        </div>
      </div>
      <div className="viewer-stage" ref={stageRef}>
        <div className="viewer-canvas" ref={canvasHostRef} />
        {renderMode === "faithful" && faithfulViewerUrl && (
          <iframe
            className="viewer-iframe"
            src={faithfulViewerUrl}
            title={`${title} - viewer fiel`}
          />
        )}
        {!manifest && <div className="viewer-empty">Conclua uma reconstrucao para visualizar o modelo aqui.</div>}
        {loading && <div className="viewer-overlay">Carregando modelo...</div>}
        {error && <div className="viewer-overlay viewer-error">{error}</div>}
      </div>
    </section>
  );
}
