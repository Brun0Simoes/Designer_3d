import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type {
  StructuredSceneCeilingNode,
  SceneType,
  StructuredSceneBlockNode,
  StructuredSceneDocument,
  StructuredSceneNode,
  StructuredScenePoint,
  StructuredSceneWallNode,
  StructuredWallOpening
} from "./types.js";

interface Point3D {
  x: number;
  y: number;
  z: number;
}

interface AlignedPoint extends StructuredScenePoint {
  y: number;
}

interface Bounds2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface OccupancyCell {
  cellX: number;
  cellZ: number;
  count: number;
  maxY: number;
}

interface QuantileBoundsOptions {
  lower: number;
  upper: number;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function quantile(values: number[], ratio: number): number {
  if (!values.length) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[index] ?? sorted[sorted.length - 1] ?? 0;
}

function computeBounds2D(points: StructuredScenePoint[]): Bounds2D {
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

function computeQuantileBounds2D(
  points: StructuredScenePoint[],
  { lower, upper }: QuantileBoundsOptions
): Bounds2D {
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

function clampBounds(bounds: Bounds2D, padding: number): Bounds2D {
  return {
    minX: bounds.minX - padding,
    maxX: bounds.maxX + padding,
    minZ: bounds.minZ - padding,
    maxZ: bounds.maxZ + padding
  };
}

function computeOccupancyBounds2D(points: StructuredScenePoint[], roomSize: number): Bounds2D | null {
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
  const occupiedCorners: StructuredScenePoint[] = [];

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

function estimateDominantAngle(points: Point3D[]): number {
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

function rotatePoint(point: StructuredScenePoint, pivot: StructuredScenePoint, angle: number): StructuredScenePoint {
  const dx = point.x - pivot.x;
  const dz = point.z - pivot.z;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  return {
    x: pivot.x + dx * cosine - dz * sine,
    z: pivot.z + dx * sine + dz * cosine
  };
}

function alignPoint(point: Point3D, pivot: StructuredScenePoint, angle: number): AlignedPoint {
  const rotated = rotatePoint({ x: point.x, z: point.z }, pivot, -angle);
  return {
    x: rotated.x,
    y: point.y,
    z: rotated.z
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
): StructuredWallOpening[] {
  const length = spanMax - spanMin;
  if (length < 1.8) {
    return [];
  }

  const candidates = points.filter((point) => {
    const distance = Math.abs(point[axis] - constant);
    if (distance > tolerance) {
      return false;
    }
    return point.y >= floorY + wallHeight * 0.03 && point.y <= floorY + wallHeight * 0.96;
  });

  const bins = Math.max(8, Math.round(length / 0.28));
  const lowerCounts = Array.from({ length: bins }, () => 0);
  const upperCounts = Array.from({ length: bins }, () => 0);
  const baseCounts = Array.from({ length: bins }, () => 0);
  const orthogonalAxis = axis === "x" ? "z" : "x";

  for (const point of candidates) {
    const projection = (point[orthogonalAxis] - spanMin) / Math.max(length, Number.EPSILON);
    const index = Math.min(bins - 1, Math.max(0, Math.floor(projection * bins)));
    const relativeHeight = (point.y - floorY) / Math.max(wallHeight, Number.EPSILON);
    if (relativeHeight >= 0.02 && relativeHeight <= 0.72) {
      lowerCounts[index] += 1;
    }
    if (relativeHeight >= 0.68 && relativeHeight <= 0.98) {
      upperCounts[index] += 1;
    }
    if (relativeHeight >= 0.02 && relativeHeight <= 0.24) {
      baseCounts[index] += 1;
    }
  }

  const sparseThreshold = Math.max(1, quantile(lowerCounts, 0.18));
  const upperSupportThreshold = Math.max(2, quantile(upperCounts, 0.55));
  const baseSupportThreshold = Math.max(2, quantile(baseCounts, 0.5));
  const openings: StructuredWallOpening[] = [];
  let gapStart = -1;

  for (let index = 0; index <= bins; index += 1) {
    const count = index < bins ? lowerCounts[index] ?? 0 : sparseThreshold + 1;
    const isGap = count <= sparseThreshold;

    if (isGap && gapStart < 0) {
      gapStart = index;
      continue;
    }

    if (!isGap && gapStart >= 0) {
      const start = spanMin + (gapStart / bins) * length;
      const end = spanMin + (index / bins) * length;
      const gapWidth = end - start;
      const upperSlice = upperCounts.slice(gapStart, index);
      const baseSlice = baseCounts.slice(gapStart, index);
      const upperSupport =
        upperSlice.reduce((sum, value) => sum + value, 0) / Math.max(upperSlice.length, 1);
      const baseSupport = baseSlice.reduce((sum, value) => sum + value, 0) / Math.max(baseSlice.length, 1);

      if (
        gapWidth >= 0.82 &&
        gapWidth <= 1.8 &&
        start > spanMin + 0.35 &&
        end < spanMax - 0.35 &&
        upperSupport >= upperSupportThreshold * 0.55
      ) {
        const isDoor = baseSupport <= baseSupportThreshold * 0.55;
        openings.push({
          start,
          end,
          bottom: isDoor ? floorY : floorY + wallHeight * 0.34,
          top: isDoor ? floorY + Math.min(2.15, wallHeight * 0.82) : floorY + wallHeight * 0.72
        });
      }
      gapStart = -1;
    }
  }

  return openings.slice(0, 3);
}

function createFallbackDoorOpening(
  spanMin: number,
  spanMax: number,
  floorY: number,
  wallHeight: number
): StructuredWallOpening[] {
  const length = spanMax - spanMin;
  if (length < 2.2) {
    return [];
  }

  const width = clampNumber(length * 0.22, 0.9, 1.08);
  const center = spanMin + length / 2;
  return [
    {
      start: center - width / 2,
      end: center + width / 2,
      bottom: floorY,
      top: floorY + Math.min(2.15, wallHeight * 0.82)
    }
  ];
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
    const count = index < bins ? smoothed[index] ?? 0 : 0;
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
): StructuredSceneBlockNode[] {
  const cellSize = Math.max(roomSize / 14, 0.28);
  const occupancy = new Map<string, OccupancyCell>();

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
    const current = occupancy.get(key) ?? { cellX, cellZ, count: 0, maxY: floorY };
    current.count += 1;
    current.maxY = Math.max(current.maxY, point.y);
    occupancy.set(key, current);
  }

  const candidateCells = [...occupancy.values()].filter((cell) => {
    const height = cell.maxY - floorY;
    if (cell.count < 12 || height < roomHeight * 0.08 || height > roomHeight * 0.6) {
      return false;
    }

    const centerX = bounds.minX + (cell.cellX + 0.5) * cellSize;
    const centerZ = bounds.minZ + (cell.cellZ + 0.5) * cellSize;
    if (centerX <= bounds.minX + cellSize || centerX >= bounds.maxX - cellSize) {
      return false;
    }
    if (centerZ <= bounds.minZ + cellSize || centerZ >= bounds.maxZ - cellSize) {
      return false;
    }

    return true;
  });

  const candidateMap = new Map(candidateCells.map((cell) => [`${cell.cellX}:${cell.cellZ}`, cell]));
  const visited = new Set<string>();
  const blocks: StructuredSceneBlockNode[] = [];
  let index = 0;

  for (const seed of candidateCells) {
    const seedKey = `${seed.cellX}:${seed.cellZ}`;
    if (visited.has(seedKey)) {
      continue;
    }

    const stack = [seed];
    const cluster: OccupancyCell[] = [];
    visited.add(seedKey);

    while (stack.length) {
      const current = stack.pop()!;
      cluster.push(current);

      for (const [offsetX, offsetZ] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1]
      ]) {
        const neighborKey = `${current.cellX + offsetX}:${current.cellZ + offsetZ}`;
        if (visited.has(neighborKey)) {
          continue;
        }

        const neighbor = candidateMap.get(neighborKey);
        if (!neighbor) {
          continue;
        }

        if (Math.abs(neighbor.maxY - current.maxY) > roomHeight * 0.18) {
          continue;
        }

        visited.add(neighborKey);
        stack.push(neighbor);
      }
    }

    if (!cluster.length) {
      continue;
    }

    const minCellX = Math.min(...cluster.map((cell) => cell.cellX));
    const maxCellX = Math.max(...cluster.map((cell) => cell.cellX));
    const minCellZ = Math.min(...cluster.map((cell) => cell.cellZ));
    const maxCellZ = Math.max(...cluster.map((cell) => cell.cellZ));
    const spanX = maxCellX - minCellX + 1;
    const spanZ = maxCellZ - minCellZ + 1;
    const footprintCells = spanX * spanZ;
    const density = cluster.length / Math.max(footprintCells, 1);
    if (density < 0.5 && cluster.length < 6) {
      continue;
    }

    const width = Math.max(cellSize * 0.82, spanX * cellSize * 0.88);
    const depth = Math.max(cellSize * 0.82, spanZ * cellSize * 0.88);
    if (width >= roomSize * 0.72 || depth >= roomSize * 0.72) {
      continue;
    }

    const centerX = bounds.minX + (minCellX + spanX / 2) * cellSize;
    const centerZ = bounds.minZ + (minCellZ + spanZ / 2) * cellSize;
    const topHeights = cluster.map((cell) => cell.maxY);
    const height = clampNumber(quantile(topHeights, 0.72) - floorY, roomHeight * 0.1, roomHeight * 0.58);
    const weightedCount = cluster.reduce((sum, cell) => sum + cell.count, 0);
    if (weightedCount < 60 || cluster.length < 2 || width < cellSize * 1.45 || depth < cellSize * 1.45) {
      continue;
    }

    blocks.push({
      id: `block-${String(index + 1).padStart(2, "0")}`,
      type: "block",
      x: centerX,
      z: centerZ,
      width,
      depth,
      y: floorY,
      height,
      confidence: clampNumber(Math.min(0.82, 0.45 + weightedCount / 320), 0.45, 0.82)
    });
    index += 1;
  }

  return blocks;
}

async function countVertices(objPath: string): Promise<number> {
  let count = 0;
  const reader = createInterface({
    input: createReadStream(objPath, { encoding: "utf8" }),
    crlfDelay: Number.POSITIVE_INFINITY
  });

  for await (const line of reader) {
    if (line.startsWith("v ")) {
      count += 1;
    }
  }

  return count;
}

async function sampleVertices(objPath: string, step: number): Promise<Point3D[]> {
  const vertices: Point3D[] = [];
  let index = 0;
  const reader = createInterface({
    input: createReadStream(objPath, { encoding: "utf8" }),
    crlfDelay: Number.POSITIVE_INFINITY
  });

  for await (const line of reader) {
    if (!line.startsWith("v ")) {
      continue;
    }

    index += 1;
    if ((index - 1) % step !== 0) {
      continue;
    }

    const [xRaw, yRaw, zRaw] = line
      .slice(2)
      .trim()
      .split(/\s+/)
      .slice(0, 3);

    const x = Number.parseFloat(xRaw ?? "");
    const y = Number.parseFloat(yRaw ?? "");
    const z = Number.parseFloat(zRaw ?? "");
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      continue;
    }

    vertices.push({ x, y, z });
  }

  return vertices;
}

export async function buildStructuredSceneFromObj(
  objPath: string,
  sceneType: SceneType
): Promise<StructuredSceneDocument | null> {
  if (sceneType !== "interior") {
    return null;
  }

  const totalVertices = await countVertices(objPath);
  if (totalVertices < 200) {
    return null;
  }

  const sampleStep = Math.max(1, Math.floor(totalVertices / 60000));
  const points = await sampleVertices(objPath, sampleStep);
  if (points.length < 100) {
    return null;
  }

  const center = points.reduce(
    (accumulator, point) => ({
      x: accumulator.x + point.x / points.length,
      z: accumulator.z + point.z / points.length
    }),
    { x: 0, z: 0 }
  );

  const dominantAngle = estimateDominantAngle(points);
  const pivot = { x: center.x, z: center.z };
  const alignedPoints = points.map((point) => alignPoint(point, pivot, dominantAngle));
  const alignedBounds = computeBounds2D(alignedPoints);
  if (!Number.isFinite(alignedBounds.minX) || !Number.isFinite(alignedBounds.minZ)) {
    return null;
  }

  const sizeX = alignedBounds.maxX - alignedBounds.minX;
  const sizeZ = alignedBounds.maxZ - alignedBounds.minZ;
  const roomSize = Math.max(sizeX, sizeZ);
  const yValues = alignedPoints.map((point) => point.y);
  const floorY = quantile(yValues, 0.08);
  const measuredCeilingY = quantile(yValues, 0.92);
  const roomHeight = Math.max(measuredCeilingY - floorY, quantile(yValues, 0.98) - floorY, 1);
  const floorBounds = buildFloorBoundsFromAlignedPoints(alignedPoints, floorY, roomHeight, roomSize);
  if (!floorBounds) {
    return null;
  }

  const wallHeight = Math.max(roomHeight * 0.86, 1.95);
  const wallThickness = Math.max(roomSize * 0.018, 0.12);
  const slabThickness = clampNumber(roomHeight * 0.06, 0.12, 0.24);
  const nodes: StructuredSceneNode[] = [];

  nodes.push({
    id: "floor-01",
    type: "floor",
    x: (floorBounds.minX + floorBounds.maxX) / 2,
    z: (floorBounds.minZ + floorBounds.maxZ) / 2,
    width: floorBounds.maxX - floorBounds.minX,
    depth: floorBounds.maxZ - floorBounds.minZ,
    y: floorY + 0.015,
    thickness: slabThickness,
    confidence: 0.88
  });

  const roomWidth = floorBounds.maxX - floorBounds.minX;
  const roomDepth = floorBounds.maxZ - floorBounds.minZ;
  const ceilingBottomY = floorY + wallHeight - slabThickness * 0.72;
  const ceilingNodes: StructuredSceneCeilingNode[] = [
    {
      id: "ceiling-01",
      type: "ceiling",
      x: (floorBounds.minX + floorBounds.maxX) / 2,
      z: floorBounds.minZ + roomDepth * 0.28,
      width: roomWidth,
      depth: roomDepth * 0.5,
      y: ceilingBottomY,
      height: slabThickness,
      confidence: 0.6
    },
    {
      id: "ceiling-02",
      type: "ceiling",
      x: floorBounds.minX + roomWidth * 0.18,
      z: floorBounds.maxZ - roomDepth * 0.18,
      width: roomWidth * 0.36,
      depth: roomDepth * 0.36,
      y: ceilingBottomY,
      height: slabThickness,
      confidence: 0.52
    }
  ];
  nodes.push(...ceilingNodes);

  const footprint: StructuredScenePoint[] = [
    { x: floorBounds.minX, z: floorBounds.minZ },
    { x: floorBounds.maxX, z: floorBounds.minZ },
    { x: floorBounds.maxX, z: floorBounds.maxZ },
    { x: floorBounds.minX, z: floorBounds.maxZ }
  ];

  let wallIndex = 0;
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

    nodes.push({
      id: `wall-${String(wallIndex + 1).padStart(2, "0")}`,
      type: "wall",
      from: current,
      to: next,
      bottom: floorY,
      height: exposedWallHeight,
      thickness: wallThickness,
      openings,
      confidence: openings.length ? 0.8 : 0.74
    } satisfies StructuredSceneWallNode);
    wallIndex += 1;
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
    const openings =
      detectOpenings(alignedPoints, "x", xLine, minZ, maxZ, floorY, wallHeight * 0.95, wallThickness * 1.7) ||
      [];
    nodes.push({
      id: `wall-${String(wallIndex + 1).padStart(2, "0")}`,
      type: "wall",
      from: { x: xLine, z: minZ },
      to: { x: xLine, z: maxZ },
      bottom: floorY,
      height: wallHeight * 0.95,
      thickness: wallThickness * 0.8,
      openings: openings.length ? openings : createFallbackDoorOpening(minZ, maxZ, floorY, wallHeight * 0.95),
      confidence: openings.length ? 0.64 : 0.5
    } satisfies StructuredSceneWallNode);
    wallIndex += 1;
  }

  for (const zLine of zLines) {
    const supporting = alignedPoints.filter((point) => Math.abs(point.z - zLine) <= interiorCellSize * 0.7);
    const xValues = valuesInRange(supporting, "x", floorBounds.minX, floorBounds.maxX);
    if (xValues.length < 12) {
      continue;
    }

    const minX = quantile(xValues, 0.08);
    const maxX = quantile(xValues, 0.92);
    const openings =
      detectOpenings(alignedPoints, "z", zLine, minX, maxX, floorY, wallHeight * 0.95, wallThickness * 1.7) ||
      [];
    nodes.push({
      id: `wall-${String(wallIndex + 1).padStart(2, "0")}`,
      type: "wall",
      from: { x: minX, z: zLine },
      to: { x: maxX, z: zLine },
      bottom: floorY,
      height: wallHeight * 0.95,
      thickness: wallThickness * 0.8,
      openings: openings.length ? openings : createFallbackDoorOpening(minX, maxX, floorY, wallHeight * 0.95),
      confidence: openings.length ? 0.64 : 0.5
    } satisfies StructuredSceneWallNode);
    wallIndex += 1;
  }

  nodes.push(...buildFeatureBlocks(alignedPoints, floorBounds, floorY, roomHeight, roomSize));

  const openingCount = nodes.reduce((sum, node) => sum + (node.type === "wall" ? node.openings.length : 0), 0);
  const referenceFrame = {
    dominantAngle,
    floorY,
    ceilingY: measuredCeilingY,
    roomHeight,
    source: "dominant-plane" as const,
    confidence: 0.82
  };

  return {
    version: 2,
    kind: "structured-scene",
    sceneType,
    generatedAt: new Date().toISOString(),
    referenceFrame,
    stats: {
      sampleCount: points.length,
      dominantAngle,
      floorY,
      ceilingY: measuredCeilingY,
      roomHeight,
      roomSize,
      gridDivisions: Math.max(14, Math.round(roomSize * 3)),
      openingCount,
      removedComponents: 0,
      removedFaces: 0
    },
    nodes
  };
}
