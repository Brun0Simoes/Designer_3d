import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  StructuredSceneBlockNode,
  StructuredSceneDocument,
  StructuredSceneFloorNode,
  StructuredSceneNode,
  StructuredSceneWallNode
} from "./types.js";

interface Vertex3 {
  x: number;
  y: number;
  z: number;
}

interface ObjBuilderState {
  lines: string[];
  vertexOffset: number;
}

function addBox(state: ObjBuilderState, center: Vertex3, width: number, height: number, depth: number, material: string): void {
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const halfDepth = depth / 2;
  const vertices: Vertex3[] = [
    { x: center.x - halfWidth, y: center.y - halfHeight, z: center.z - halfDepth },
    { x: center.x + halfWidth, y: center.y - halfHeight, z: center.z - halfDepth },
    { x: center.x + halfWidth, y: center.y + halfHeight, z: center.z - halfDepth },
    { x: center.x - halfWidth, y: center.y + halfHeight, z: center.z - halfDepth },
    { x: center.x - halfWidth, y: center.y - halfHeight, z: center.z + halfDepth },
    { x: center.x + halfWidth, y: center.y - halfHeight, z: center.z + halfDepth },
    { x: center.x + halfWidth, y: center.y + halfHeight, z: center.z + halfDepth },
    { x: center.x - halfWidth, y: center.y + halfHeight, z: center.z + halfDepth }
  ];

  vertices.forEach((vertex) => state.lines.push(`v ${vertex.x} ${vertex.y} ${vertex.z}`));
  state.lines.push(`usemtl ${material}`);
  const faces = [
    [1, 2, 3], [1, 3, 4],
    [5, 8, 7], [5, 7, 6],
    [1, 5, 6], [1, 6, 2],
    [2, 6, 7], [2, 7, 3],
    [3, 7, 8], [3, 8, 4],
    [4, 8, 5], [4, 5, 1]
  ];
  faces.forEach((face) => state.lines.push(`f ${face.map((index) => index + state.vertexOffset).join(" ")}`));
  state.vertexOffset += vertices.length;
}

function addFloor(state: ObjBuilderState, node: StructuredSceneFloorNode): void {
  addBox(
    state,
    { x: node.x, y: node.y + node.thickness / 2, z: node.z },
    node.width,
    node.thickness,
    node.depth,
    "floor"
  );
}

function addBlock(state: ObjBuilderState, node: StructuredSceneBlockNode): void {
  addBox(
    state,
    { x: node.x, y: node.y + node.height / 2, z: node.z },
    node.width,
    node.height,
    node.depth,
    "block"
  );
}

function addWallSegment(
  state: ObjBuilderState,
  from: { x: number; z: number },
  to: { x: number; z: number },
  bottom: number,
  top: number,
  thickness: number,
  material: string
): void {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const length = Math.hypot(dx, dz);
  const height = top - bottom;
  if (length <= 0.05 || height <= 0.05) {
    return;
  }

  const center = {
    x: (from.x + to.x) / 2,
    y: bottom + height / 2,
    z: (from.z + to.z) / 2
  };
  const horizontal = { x: dx / length, z: dz / length };
  const normal = { x: -horizontal.z * thickness / 2, z: horizontal.x * thickness / 2 };
  const vertices: Vertex3[] = [
    { x: from.x - normal.x, y: bottom, z: from.z - normal.z },
    { x: to.x - normal.x, y: bottom, z: to.z - normal.z },
    { x: to.x - normal.x, y: top, z: to.z - normal.z },
    { x: from.x - normal.x, y: top, z: from.z - normal.z },
    { x: from.x + normal.x, y: bottom, z: from.z + normal.z },
    { x: to.x + normal.x, y: bottom, z: to.z + normal.z },
    { x: to.x + normal.x, y: top, z: to.z + normal.z },
    { x: from.x + normal.x, y: top, z: from.z + normal.z }
  ];

  vertices.forEach((vertex) => state.lines.push(`v ${vertex.x} ${vertex.y} ${vertex.z}`));
  state.lines.push(`usemtl ${material}`);
  const faces = [
    [1, 2, 3], [1, 3, 4],
    [5, 8, 7], [5, 7, 6],
    [1, 5, 6], [1, 6, 2],
    [2, 6, 7], [2, 7, 3],
    [3, 7, 8], [3, 8, 4],
    [4, 8, 5], [4, 5, 1]
  ];
  faces.forEach((face) => state.lines.push(`f ${face.map((index) => index + state.vertexOffset).join(" ")}`));
  state.vertexOffset += vertices.length;
  void center;
}

function addWall(state: ObjBuilderState, node: StructuredSceneWallNode): void {
  const dx = node.to.x - node.from.x;
  const dz = node.to.z - node.from.z;
  const length = Math.hypot(dx, dz);
  if (length <= 0.05) {
    return;
  }

  const direction = { x: dx / length, z: dz / length };
  const sortedOpenings = [...node.openings].sort((left, right) => left.start - right.start);
  let cursor = 0;

  const addSection = (start: number, end: number, bottom: number, top: number) => {
    const segmentLength = end - start;
    if (segmentLength <= 0.08) {
      return;
    }

    const from = {
      x: node.from.x + direction.x * start,
      z: node.from.z + direction.z * start
    };
    const to = {
      x: node.from.x + direction.x * end,
      z: node.from.z + direction.z * end
    };
    addWallSegment(state, from, to, bottom, top, node.thickness, "wall");
  };

  for (const opening of sortedOpenings) {
    addSection(cursor, opening.start, node.bottom, node.bottom + node.height);
    addSection(opening.start, opening.end, opening.top, node.bottom + node.height);
    cursor = opening.end;
  }

  addSection(cursor, length, node.bottom, node.bottom + node.height);
}

export async function exportStructuredSceneToObj(document: StructuredSceneDocument, outputDir: string): Promise<{ objPath: string; mtlPath: string; fileName: string }> {
  const objFileName = "clean-layout.obj";
  const mtlFileName = "clean-layout.mtl";
  const objPath = join(outputDir, objFileName);
  const mtlPath = join(outputDir, mtlFileName);

  const state: ObjBuilderState = {
    lines: [`mtllib ${basename(mtlPath)}`],
    vertexOffset: 0
  };

  for (const node of document.nodes) {
    if (node.type === "floor") {
      addFloor(state, node);
      continue;
    }
    if (node.type === "ceiling") {
      addBox(
        state,
        { x: node.x, y: node.y + node.height / 2, z: node.z },
        node.width,
        node.height,
        node.depth,
        "ceiling"
      );
      continue;
    }
    if (node.type === "wall") {
      addWall(state, node);
      continue;
    }
    if (node.type === "block") {
      addBlock(state, node);
    }
  }

  const mtl = [
    "newmtl floor",
    "Kd 0.88 0.88 0.84",
    "Ka 0.20 0.20 0.20",
    "Ns 8.0",
    "",
    "newmtl ceiling",
    "Kd 0.92 0.93 0.94",
    "Ka 0.20 0.20 0.20",
    "Ns 4.0",
    "",
    "newmtl wall",
    "Kd 0.62 0.65 0.66",
    "Ka 0.18 0.18 0.18",
    "Ns 8.0",
    "",
    "newmtl block",
    "Kd 0.44 0.63 0.61",
    "Ka 0.16 0.16 0.16",
    "Ns 4.0",
    ""
  ].join("\n");

  await writeFile(objPath, `${state.lines.join("\n")}\n`, "utf8");
  await writeFile(mtlPath, mtl, "utf8");
  return { objPath, mtlPath, fileName: objFileName };
}
