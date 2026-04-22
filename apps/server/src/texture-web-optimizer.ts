import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import sharp from "sharp";
import { ensureDir, pathExists } from "./fs-utils.js";
import type { AtlasStats } from "./types.js";

export interface WebTextureAsset {
  objPath: string;
  mtlPath: string;
  atlasStats: AtlasStats;
}

export const WEB_TEXTURE_MAX_SIDE = 8192;

const TEXTURE_DIRECTIVES = new Set(["map_kd", "map_ka", "map_ke"]);
const SUPPORTED_TEXTURE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"]);

function tokenizeMtlLine(line: string): string[] {
  return line.match(/"[^"]+"|\S+/g)?.map((token) => token.replace(/^"|"$/g, "")) ?? [];
}

function isInsideRoot(root: string, candidate: string): boolean {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${sep}`);
}

function rewriteObjMtllib(rawObj: string, mtlName: string): string {
  let inserted = false;
  const lines = rawObj.split(/\r?\n/).filter((line) => !line.trim().startsWith("mtllib "));
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.startsWith("v ")) {
      lines.splice(index, 0, `mtllib ${mtlName}`);
      inserted = true;
      break;
    }
  }

  if (!inserted) {
    lines.unshift(`mtllib ${mtlName}`);
  }

  return lines.join("\n");
}

async function writeWebTexture(sourcePath: string, targetPath: string): Promise<{
  downscaled: boolean;
  maxSide: number;
}> {
  const metadata = await sharp(sourcePath, { failOn: "none", limitInputPixels: false }).metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  const maxSide = Math.max(width, height);
  if (!width || !height) {
    await copyFile(sourcePath, targetPath);
    return { downscaled: false, maxSide: 0 };
  }

  if (maxSide <= WEB_TEXTURE_MAX_SIDE) {
    await copyFile(sourcePath, targetPath);
    return { downscaled: false, maxSide };
  }

  let pipeline = sharp(sourcePath, { failOn: "none", limitInputPixels: false })
    .rotate()
    .resize({
      width: WEB_TEXTURE_MAX_SIDE,
      height: WEB_TEXTURE_MAX_SIDE,
      fit: "inside",
      withoutEnlargement: true
    });

  const extension = extname(targetPath).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") {
    pipeline = pipeline.jpeg({ quality: 94, mozjpeg: true });
  } else if (extension === ".webp") {
    pipeline = pipeline.webp({ quality: 94 });
  } else if (extension === ".tif" || extension === ".tiff") {
    pipeline = pipeline.tiff({ quality: 94 });
  } else {
    pipeline = pipeline.png({ compressionLevel: 4, adaptiveFiltering: false });
  }

  await pipeline.toFile(targetPath);
  return { downscaled: true, maxSide: WEB_TEXTURE_MAX_SIDE };
}

export async function createWebTextureAsset(
  modelDir: string,
  sourceObjPath: string,
  sourceMtlPath: string | null
): Promise<WebTextureAsset | null> {
  if (!sourceMtlPath || !(await pathExists(sourceMtlPath))) {
    return null;
  }

  const sourceObjRaw = await readFile(sourceObjPath, "utf8");
  const sourceMtlRaw = await readFile(sourceMtlPath, "utf8");
  const webTextureDir = join(modelDir, "web-textures");
  await ensureDir(webTextureDir);

  const sourceMtlDir = dirname(sourceMtlPath);
  const textureMap = new Map<string, string>();
  let generatedAtlases = 0;
  let downscaledTextures = 0;
  let preservedOriginalTextures = 0;
  let maxAtlasSide = 0;

  const mtlLines = await Promise.all(
    sourceMtlRaw.split(/\r?\n/).map(async (line) => {
      const tokens = tokenizeMtlLine(line.trim());
      const directive = tokens[0]?.toLowerCase();
      if (!directive || !TEXTURE_DIRECTIVES.has(directive) || tokens.length < 2) {
        return line;
      }

      const sourceRef = tokens[tokens.length - 1]!;
      const sourceTexturePath = resolve(sourceMtlDir, sourceRef);
      if (!isInsideRoot(modelDir, sourceTexturePath) || !SUPPORTED_TEXTURE_EXTENSIONS.has(extname(sourceTexturePath).toLowerCase())) {
        return line;
      }

      let targetRef = textureMap.get(sourceTexturePath);
      if (!targetRef) {
        const targetName = `web-${basename(sourceTexturePath)}`;
        const targetPath = join(webTextureDir, targetName);
        const result = await writeWebTexture(sourceTexturePath, targetPath);
        const size = await stat(targetPath);
        targetRef = `web-textures/${targetName}`.replace(/\\/g, "/");
        textureMap.set(sourceTexturePath, targetRef);
        generatedAtlases += 1;
        downscaledTextures += result.downscaled ? 1 : 0;
        preservedOriginalTextures += result.downscaled ? 0 : 1;
        maxAtlasSide = Math.max(maxAtlasSide, result.maxSide);
        if (size.size <= 0) {
          throw new Error(`Textura web vazia gerada para ${basename(sourceTexturePath)}.`);
        }
      }

      return `${tokens.slice(0, -1).join(" ")} ${targetRef}`;
    })
  );

  const sourceBase = basename(sourceObjPath, extname(sourceObjPath));
  const webObjPath = join(modelDir, `${sourceBase}-web.obj`);
  const webMtlName = `${sourceBase}-web.mtl`;
  const webMtlPath = join(modelDir, webMtlName);

  if (generatedAtlases === 0) {
    return null;
  }

  await writeFile(webMtlPath, mtlLines.join("\n"), "utf8");
  await writeFile(webObjPath, rewriteObjMtllib(sourceObjRaw, webMtlName), "utf8");

  return {
    objPath: webObjPath,
    mtlPath: webMtlPath,
    atlasStats: {
      generatedAtlases,
      maxAtlasSide,
      downscaledTextures,
      preservedOriginalTextures
    }
  };
}
