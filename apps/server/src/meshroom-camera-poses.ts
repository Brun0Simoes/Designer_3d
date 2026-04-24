import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";

interface Vertex3 {
  x: number;
  y: number;
  z: number;
}

interface Bounds3 {
  min: Vertex3;
  max: Vertex3;
}

export interface MeshroomCameraPose {
  poseId: string;
  viewId: string | null;
  imagePath: string | null;
  imageName: string | null;
  center: Vertex3;
  rotation: number[];
}

export interface MeshroomCameraPoseSet {
  sourcePath: string;
  cameras: MeshroomCameraPose[];
  bounds: Bounds3;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => Number.parseFloat(String(item)))
    .filter((item) => Number.isFinite(item));
}

function boundsFromCenters(cameras: MeshroomCameraPose[]): Bounds3 {
  return cameras.reduce(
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
  );
}

async function findCameraSfmFiles(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await findCameraSfmFiles(entryPath)));
      continue;
    }

    if (entry.isFile() && entry.name.toLowerCase() === "cameras.sfm") {
      files.push(entryPath);
    }
  }

  return files;
}

export async function parseMeshroomCameraPoseSet(sourcePath: string): Promise<MeshroomCameraPoseSet | null> {
  const raw = JSON.parse(await readFile(sourcePath, "utf8")) as {
    views?: Array<Record<string, unknown>>;
    poses?: Array<Record<string, unknown>>;
  };

  const viewsByPoseId = new Map<string, Record<string, unknown>>();
  for (const view of raw.views ?? []) {
    const poseId = asString(view.poseId);
    if (poseId) {
      viewsByPoseId.set(poseId, view);
    }
  }

  const cameras: MeshroomCameraPose[] = [];
  for (const poseRecord of raw.poses ?? []) {
    const poseId = asString(poseRecord.poseId);
    const transform = (poseRecord.pose as Record<string, unknown> | undefined)?.transform as Record<string, unknown> | undefined;
    const centerValues = parseNumberArray(transform?.center);
    const rotation = parseNumberArray(transform?.rotation);
    if (!poseId || centerValues.length < 3) {
      continue;
    }

    const view = viewsByPoseId.get(poseId);
    const imagePath = asString(view?.path);
    cameras.push({
      poseId,
      viewId: asString(view?.viewId),
      imagePath,
      imageName: imagePath ? basename(imagePath.replace(/\\/g, "/")) : null,
      center: {
        x: centerValues[0]!,
        y: centerValues[1]!,
        z: centerValues[2]!
      },
      rotation
    });
  }

  if (cameras.length < 3) {
    return null;
  }

  return {
    sourcePath,
    cameras,
    bounds: boundsFromCenters(cameras)
  };
}

export async function findMeshroomCameraPoseSet(workspaceDir: string): Promise<MeshroomCameraPoseSet | null> {
  const structureFromMotionDir = join(workspaceDir, "MeshroomCache", "StructureFromMotion");
  const candidates = await findCameraSfmFiles(structureFromMotionDir);
  if (!candidates.length) {
    return null;
  }

  const ranked = await Promise.all(
    candidates.map(async (candidate) => ({
      candidate,
      size: (await stat(candidate)).size
    }))
  );
  ranked.sort((left, right) => right.size - left.size);

  for (const { candidate } of ranked) {
    try {
      const parsed = await parseMeshroomCameraPoseSet(candidate);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Try the next candidate. A partial SFM should not block recovery.
    }
  }

  return null;
}
