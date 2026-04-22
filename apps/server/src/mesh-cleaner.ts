import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { ReferenceFrame, SceneType } from "./types.js";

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

function formatVertexReference(ref: FaceVertexRef, vMap: Map<number, number>, vtMap: Map<number, number>, vnMap: Map<number, number>): string {
  const mappedV = vMap.get(ref.v) ?? 0;
  const mappedVt = ref.vt ? vtMap.get(ref.vt) ?? 0 : 0;
  const mappedVn = ref.vn ? vnMap.get(ref.vn) ?? 0 : 0;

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
  reverse = false
): string {
  const refs = reverse ? [...face.vertices].reverse() : face.vertices;
  return refs.map((ref) => formatVertexReference(ref, vMap, vtMap, vnMap)).join(" ");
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
  sceneType: SceneType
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
      referenceFrame: computeReferenceFrame(parsed.vertices)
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
      referenceFrame: computeReferenceFrame(parsed.vertices)
    };
  }

  const usedVertices = new Set<number>();
  const usedTexCoords = new Set<number>();
  const usedNormals = new Set<number>();
  for (const face of keptFaces) {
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
  const lines: string[] = [];
  const faithfulFileName = `${basename(sourceObjPath, extname(sourceObjPath))}-faithful.obj`;
  const faithfulObjPath = join(destinationDir, faithfulFileName);
  const faithfulMtlName = `${basename(faithfulFileName, extname(faithfulFileName))}.mtl`;
  const faithfulVertices = sortedVertices.map((index) => parsed.vertices[index - 1]!);
  const referenceFrame = computeReferenceFrame(faithfulVertices);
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
  let interiorMaterialMap: Map<string | null, string> | null = null;

  if (sceneType === "interior") {
    const interiorMaterials = new Set<string | null>();

    for (const face of keptFaces) {
      if (isExteriorInteriorSurface(face, parsed.vertices, faithfulWorldMin, faithfulWorldMax, referenceFrame)) {
        exteriorFaces.add(face);
      } else {
        interiorMaterials.add(face.material);
      }
    }

    interiorMaterialMap = buildPrefixedMaterialMap(interiorMaterials, "interior", "interior_default");
    await writeFaithfulInteriorMtl(sourceObjPath, destinationDir, faithfulMtlName, parsed.mtllibs, interiorMaterialMap);
    lines.push(`mtllib ${faithfulMtlName}`);
  } else {
    parsed.mtllibs.forEach((mtllib) => lines.push(`mtllib ${mtllib}`));
  }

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

  for (const face of keptFaces) {
    if (sceneType === "interior" && interiorMaterialMap) {
      const material = exteriorFaces.has(face)
        ? "exterior_shell"
        : interiorMaterialMap.get(face.material) ?? "interior_default";
      writeFace(material, formatFaceReferences(face, vertexMap, texCoordMap, normalMap));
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
    keptFaces: keptFaces.length,
    referenceFrame
  };
}
