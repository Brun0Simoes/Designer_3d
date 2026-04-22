import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import sharp from "sharp";
import { listFilesRecursive, pathExists } from "./fs-utils.js";
import type { SceneType } from "./types.js";

export interface TextureSharpnessResult {
  processedTextures: number;
  skippedTextures: number;
  errors: string[];
}

const SUPPORTED_TEXTURE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"]);
const DIFFUSE_MAP_DIRECTIVES = new Set(["map_kd", "map_ka", "map_ke"]);
const MAX_SAFE_TEXTURE_BYTES = 512 * 1024 * 1024;

function tokenizeMtlLine(line: string): string[] {
  return line.match(/"[^"]+"|\S+/g)?.map((token) => token.replace(/^"|"$/g, "")) ?? [];
}

function isInsideRoot(root: string, candidate: string): boolean {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${sep}`);
}

export function collectMtlTexturePaths(modelDir: string, mtlPath: string, rawMtl: string): string[] {
  const texturePaths = new Set<string>();
  const mtlDir = dirname(mtlPath);

  for (const rawLine of rawMtl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const tokens = tokenizeMtlLine(line);
    const directive = tokens[0]?.toLowerCase();
    if (!directive || !DIFFUSE_MAP_DIRECTIVES.has(directive) || tokens.length < 2) {
      continue;
    }

    const relativeTexturePath = tokens[tokens.length - 1]!;
    const texturePath = resolve(mtlDir, relativeTexturePath);
    if (isInsideRoot(modelDir, texturePath) && SUPPORTED_TEXTURE_EXTENSIONS.has(extname(texturePath).toLowerCase())) {
      texturePaths.add(texturePath);
    }
  }

  return [...texturePaths];
}

async function sharpenTextureInPlace(texturePath: string): Promise<boolean> {
  const file = await stat(texturePath);
  if (file.size > MAX_SAFE_TEXTURE_BYTES) {
    return false;
  }

  const metadata = await sharp(texturePath, { failOn: "none", limitInputPixels: false }).metadata();
  if (!metadata.width || !metadata.height || metadata.width < 512 || metadata.height < 512) {
    return false;
  }

  let pipeline = sharp(texturePath, { failOn: "none", limitInputPixels: false })
    .rotate()
    .sharpen({
      sigma: 0.65,
      m1: 0.35,
      m2: 1.25,
      x1: 2,
      y2: 6,
      y3: 12
    });

  const extension = extname(texturePath).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") {
    pipeline = pipeline.jpeg({ quality: 94, mozjpeg: true });
  } else if (extension === ".webp") {
    pipeline = pipeline.webp({ quality: 94 });
  } else if (extension === ".png") {
    pipeline = pipeline.png({ compressionLevel: 6, adaptiveFiltering: true });
  } else if (extension === ".tif" || extension === ".tiff") {
    pipeline = pipeline.tiff({ quality: 94 });
  }

  const sharpened = await pipeline.toBuffer();
  await writeFile(texturePath, sharpened);
  return true;
}

export async function enhanceTextureSharpness(modelDir: string, sceneType: SceneType): Promise<TextureSharpnessResult> {
  const result: TextureSharpnessResult = {
    processedTextures: 0,
    skippedTextures: 0,
    errors: []
  };

  if (sceneType !== "interior") {
    return result;
  }

  const mtlFiles = (await listFilesRecursive(modelDir)).filter((file) => extname(file).toLowerCase() === ".mtl");
  const texturePaths = new Set<string>();
  for (const mtlFile of mtlFiles) {
    const rawMtl = await readFile(mtlFile, "utf8");
    collectMtlTexturePaths(modelDir, mtlFile, rawMtl).forEach((texturePath) => texturePaths.add(texturePath));
  }

  for (const texturePath of texturePaths) {
    try {
      if (!(await pathExists(texturePath))) {
        result.skippedTextures += 1;
        continue;
      }

      if (await sharpenTextureInPlace(texturePath)) {
        result.processedTextures += 1;
      } else {
        result.skippedTextures += 1;
      }
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : `Falha ao realcar textura ${texturePath}.`);
    }
  }

  return result;
}
