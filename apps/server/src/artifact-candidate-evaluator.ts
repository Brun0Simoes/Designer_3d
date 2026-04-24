import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import sharp from "sharp";
import { pathExists } from "./fs-utils.js";
import { WEB_TEXTURE_MAX_SIDE } from "./texture-web-optimizer.js";
import type {
  ArtifactCandidate,
  ArtifactCandidateId,
  ArtifactCandidateMetrics,
  AtlasStats,
  BaselineComparison,
  HoleStats,
  InteriorVolumeStats,
  RenderabilityReport,
  SceneType,
  TextureStats,
  ViewerCompatibility
} from "./types.js";

export interface MeshCandidateInput {
  id: ArtifactCandidateId;
  label: string;
  objPath: string;
  mtlPath: string | null;
}

export interface SplatCandidateInput {
  id: ArtifactCandidateId;
  label: string;
  splatPath: string | null;
  viewerUrl: string | null;
}

export interface ArtifactCandidateEvaluation {
  candidates: ArtifactCandidate[];
  selectedCandidate: ArtifactCandidateId;
  selectedMesh: MeshCandidateInput;
  selectedSplat: SplatCandidateInput | null;
  textureStats: TextureStats;
  holeStats: HoleStats;
  renderability: RenderabilityReport;
  baselineComparison: BaselineComparison;
  viewerCompatibility: ViewerCompatibility;
  textureReportPath: string;
  visualReportPath: string;
  decisionReason: string;
}

interface ObjStats {
  faces: number;
  texturedFaces: number;
  interiorFaces: number;
  exteriorFaces: number;
  materials: Set<string>;
}

interface TextureSummary {
  textureCount: number;
  maxTextureSide: number;
  largestTextureBytes: number;
  missingTextures: number;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${sep}`);
}

function tokenizeMtlLine(line: string): string[] {
  return line.match(/"[^"]+"|\S+/g)?.map((token) => token.replace(/^"|"$/g, "")) ?? [];
}

async function collectMtlTextures(modelDir: string, mtlPath: string | null): Promise<{
  texturedMaterials: Set<string>;
  texturePaths: string[];
  missingTextures: number;
}> {
  const texturedMaterials = new Set<string>();
  const texturePaths = new Set<string>();
  let missingTextures = 0;
  if (!mtlPath || !(await pathExists(mtlPath))) {
    return { texturedMaterials, texturePaths: [], missingTextures };
  }

  const raw = await readFile(mtlPath, "utf8");
  const mtlDir = dirname(mtlPath);
  let activeMaterial: string | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("newmtl ")) {
      activeMaterial = line.slice(7).trim();
      continue;
    }

    const tokens = tokenizeMtlLine(line);
    const directive = tokens[0]?.toLowerCase();
    if (!directive || !["map_kd", "map_ka", "map_ke"].includes(directive) || tokens.length < 2) {
      continue;
    }

    if (activeMaterial) {
      texturedMaterials.add(activeMaterial);
    }

    const texturePath = resolve(mtlDir, tokens[tokens.length - 1]!);
    if (!isInsideRoot(modelDir, texturePath) || !(await pathExists(texturePath))) {
      missingTextures += 1;
      continue;
    }
    texturePaths.add(texturePath);
  }

  return { texturedMaterials, texturePaths: [...texturePaths], missingTextures };
}

async function summarizeTextures(texturePaths: string[], missingTextures: number): Promise<TextureSummary> {
  let maxTextureSide = 0;
  let largestTextureBytes = 0;
  for (const texturePath of texturePaths) {
    const file = await stat(texturePath);
    largestTextureBytes = Math.max(largestTextureBytes, file.size);
    try {
      const metadata = await sharp(texturePath, { failOn: "none", limitInputPixels: false }).metadata();
      maxTextureSide = Math.max(maxTextureSide, metadata.width ?? 0, metadata.height ?? 0);
    } catch {
      maxTextureSide = Math.max(maxTextureSide, 1);
    }
  }

  return {
    textureCount: texturePaths.length,
    maxTextureSide,
    largestTextureBytes,
    missingTextures
  };
}

async function readObjStats(objPath: string, texturedMaterials: Set<string>): Promise<ObjStats> {
  const raw = await readFile(objPath, "utf8");
  let activeMaterial = "";
  const stats: ObjStats = {
    faces: 0,
    texturedFaces: 0,
    interiorFaces: 0,
    exteriorFaces: 0,
    materials: new Set<string>()
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("usemtl ")) {
      activeMaterial = line.slice(7).trim();
      if (activeMaterial) {
        stats.materials.add(activeMaterial);
      }
      continue;
    }

    if (!line.startsWith("f ")) {
      continue;
    }

    stats.faces += 1;
    if (texturedMaterials.has(activeMaterial)) {
      stats.texturedFaces += 1;
    }
    if (activeMaterial.startsWith("interior_")) {
      stats.interiorFaces += 1;
    }
    if (activeMaterial === "exterior_shell" || activeMaterial.startsWith("exterior_")) {
      stats.exteriorFaces += 1;
    }
  }

  return stats;
}

function computeCandidateScore(metrics: ArtifactCandidateMetrics): number {
  if (!metrics.renderable) {
    return 0;
  }

  const coverage = metrics.faces > 0 ? metrics.texturedFaces / metrics.faces : 0;
  const interiorCoverage = metrics.interiorFaces > 0 ? metrics.texturedFaces / Math.max(metrics.interiorFaces, 1) : coverage;
  const geometryScore = Math.min(1, metrics.faces / 750_000);
  const textureScore = Math.min(1, Math.max(coverage, interiorCoverage));
  const webScore = metrics.webSafe ? 1 : 0.55;
  const atlasScore = metrics.textureCount > 0 ? Math.min(1, metrics.textureCount / 2) : 0;
  const shellPenalty = metrics.exteriorFaces > metrics.faces * 0.35 ? 0.92 : 1;
  return Math.round((geometryScore * 22 + textureScore * 42 + webScore * 24 + atlasScore * 12) * shellPenalty * 100) / 100;
}

function candidateRequiresPhotographicTexture(id: ArtifactCandidateId): boolean {
  return id === "faithful-web" || id === "faithful-clean";
}

async function evaluateMeshCandidate(modelDir: string, candidate: MeshCandidateInput): Promise<ArtifactCandidate> {
  const { texturedMaterials, texturePaths, missingTextures } = await collectMtlTextures(modelDir, candidate.mtlPath);
  const objStats = await readObjStats(candidate.objPath, texturedMaterials);
  const textureSummary = await summarizeTextures(texturePaths, missingTextures);
  const metrics: ArtifactCandidateMetrics = {
    faces: objStats.faces,
    texturedFaces: objStats.texturedFaces,
    interiorFaces: objStats.interiorFaces,
    exteriorFaces: objStats.exteriorFaces,
    textureCount: textureSummary.textureCount,
    maxTextureSide: textureSummary.maxTextureSide,
    largestTextureBytes: textureSummary.largestTextureBytes,
    webSafe: textureSummary.maxTextureSide <= WEB_TEXTURE_MAX_SIDE,
    renderable: objStats.faces > 0 && missingTextures === 0,
    score: 0
  };
  metrics.score = computeCandidateScore(metrics);
  const requiresTexture = candidateRequiresPhotographicTexture(candidate.id);
  const hasPhotographicTexture = metrics.textureCount > 0 && metrics.texturedFaces > 0;
  const publishable = metrics.renderable && (!requiresTexture || hasPhotographicTexture);
  const reason = !metrics.renderable
    ? `Candidato nao renderizavel: faces=${metrics.faces}, texturas ausentes=${missingTextures}.`
    : requiresTexture && !hasPhotographicTexture
      ? "Candidato fiel sem textura fotografica; bloqueado para evitar publicar malha lisa como reconstrucao fiel."
      : null;

  return {
    id: candidate.id,
    label: candidate.label,
    type: "mesh",
    selected: false,
    publishable,
    reason,
    metrics
  };
}

async function evaluateSplatCandidate(candidate: SplatCandidateInput): Promise<ArtifactCandidate> {
  const renderable = Boolean(candidate.splatPath && candidate.viewerUrl && (await pathExists(candidate.splatPath)));
  const metrics: ArtifactCandidateMetrics = {
    faces: 0,
    texturedFaces: 0,
    interiorFaces: 0,
    exteriorFaces: 0,
    textureCount: renderable ? 1 : 0,
    maxTextureSide: 0,
    largestTextureBytes: candidate.splatPath && (await pathExists(candidate.splatPath)) ? (await stat(candidate.splatPath)).size : 0,
    webSafe: renderable,
    renderable,
    score: renderable ? 100 : 0
  };

  return {
    id: candidate.id,
    label: candidate.label,
    type: "splat",
    selected: false,
    publishable: renderable,
    reason: renderable ? null : "Splat sem viewer local renderizavel; mantendo mesh como fiel.",
    metrics
  };
}

function chooseMeshCandidate(
  inputs: MeshCandidateInput[],
  candidates: ArtifactCandidate[]
): MeshCandidateInput {
  const preferred = ["faithful-web", "faithful-clean", "meshroom-baseline"] as ArtifactCandidateId[];
  for (const id of preferred) {
    const candidate = candidates.find((item) => item.id === id && item.publishable && item.metrics.renderable);
    if (!candidate || candidate.type !== "mesh") {
      continue;
    }
    const input = inputs.find((item) => item.id === id);
    if (input) {
      return input;
    }
  }

  return inputs[0]!;
}

function chooseSelectedCandidate(input: {
  sceneType: SceneType;
  meshInputs: MeshCandidateInput[];
  splatInput: SplatCandidateInput | null;
  candidates: ArtifactCandidate[];
}): {
  selectedCandidateId: ArtifactCandidateId;
  selectedMesh: MeshCandidateInput;
  selectedSplat: SplatCandidateInput | null;
} {
  const selectedMesh = chooseMeshCandidate(input.meshInputs, input.candidates);
  const splatCandidate = input.candidates.find(
    (candidate) => candidate.id === "splat" && candidate.type === "splat" && candidate.publishable && candidate.metrics.renderable
  );

  if (input.sceneType === "interior" && input.splatInput && splatCandidate) {
    return {
      selectedCandidateId: "splat",
      selectedMesh,
      selectedSplat: input.splatInput
    };
  }

  return {
    selectedCandidateId: selectedMesh.id,
    selectedMesh,
    selectedSplat: null
  };
}

function buildTextureStats(
  selected: ArtifactCandidate,
  atlasStats: AtlasStats,
  interiorVolumeStats: InteriorVolumeStats | null | undefined
): TextureStats {
  const interiorFaceCoverage =
    interiorVolumeStats
      ? interiorVolumeStats.interiorTextureCoverage
      : selected.metrics.interiorFaces > 0
      ? selected.metrics.texturedFaces / selected.metrics.interiorFaces
      : selected.metrics.faces > 0
        ? selected.metrics.texturedFaces / selected.metrics.faces
        : 0;

  return {
    textureCount: selected.metrics.textureCount,
    maxTextureSide: selected.metrics.maxTextureSide,
    largestTextureBytes: selected.metrics.largestTextureBytes,
    webAtlasCount: atlasStats.generatedAtlases,
    webMaxTextureSide: atlasStats.maxAtlasSide,
    interiorFaceCoverage: Math.round(Math.min(1, interiorFaceCoverage) * 1000) / 1000,
    exteriorNeutralizedFaces: interiorVolumeStats?.exteriorShellFaces ?? selected.metrics.exteriorFaces,
    exteriorTextureLeakRatio: interiorVolumeStats?.exteriorTextureLeakRatio ?? 0,
    seamScore: Math.round((selected.metrics.textureCount >= 2 ? 0.74 : 0.62) * 100) / 100
  };
}

function buildBaselineComparison(selected: ArtifactCandidate): BaselineComparison {
  const reasons: string[] = [];
  if (!selected.metrics.renderable) {
    reasons.push("O candidato selecionado nao renderiza.");
  }
  if (!selected.metrics.webSafe) {
    reasons.push("O candidato usa textura acima do limite web seguro.");
  }
  if (selected.metrics.textureCount <= 1) {
    reasons.push("O candidato usa apenas um atlas; manter blending conservador do Teste8.");
  }
  if (selected.metrics.interiorFaces > 0 && selected.metrics.texturedFaces / selected.metrics.interiorFaces < 0.72) {
    reasons.push("Cobertura texturizada interna abaixo do minimo seguro.");
  }

  const baselineCompatible = selected.metrics.renderable && selected.metrics.webSafe && reasons.length <= 1;
  return {
    baselineId: "20260419005335-vxxwax",
    baselineProfile: "teste8-compatible",
    selectedCandidate: selected.id,
    baselineCompatible,
    regressionRisk: baselineCompatible ? "low" : selected.metrics.renderable ? "medium" : "high",
    reasons
  };
}

export async function evaluateArtifactCandidates(input: {
  sceneType: SceneType;
  modelDir: string;
  meshCandidates: MeshCandidateInput[];
  splatCandidate: SplatCandidateInput | null;
  atlasStats: AtlasStats;
  removedComponents: number;
  removedFaces: number;
  interiorVolumeStats?: InteriorVolumeStats | null;
}): Promise<ArtifactCandidateEvaluation> {
  const meshCandidates = await Promise.all(
    input.meshCandidates.map((candidate) => evaluateMeshCandidate(input.modelDir, candidate))
  );
  const candidates = input.splatCandidate
    ? [await evaluateSplatCandidate(input.splatCandidate), ...meshCandidates]
    : meshCandidates;

  const { selectedCandidateId, selectedMesh, selectedSplat } = chooseSelectedCandidate({
    sceneType: input.sceneType,
    meshInputs: input.meshCandidates,
    splatInput: input.splatCandidate,
    candidates
  });
  const selected = candidates.find((candidate) => candidate.id === selectedCandidateId)!;
  const selectedMeshCandidate = candidates.find((candidate) => candidate.id === selectedMesh.id) ?? selected;
  const markedCandidates = candidates.map((candidate) => ({
    ...candidate,
    selected: candidate.id === selectedCandidateId
  }));

  const textureStats = buildTextureStats(selectedMeshCandidate, input.atlasStats, input.interiorVolumeStats);
  const holeStats: HoleStats = {
    estimatedHoleRatio: Math.round((input.removedFaces / Math.max(selectedMeshCandidate.metrics.faces + input.removedFaces, 1)) * 1000) / 1000,
    removedComponents: input.removedComponents,
    removedFaces: input.removedFaces,
    largeHoleRisk: input.removedFaces > selectedMeshCandidate.metrics.faces * 1.4
  };
  const renderability: RenderabilityReport = {
    faithfulNonEmpty: selected.metrics.renderable,
    selectedNonEmpty: selected.type === "splat" ? selected.metrics.renderable : selected.metrics.faces > 0,
    checkedAt: new Date().toISOString(),
    reason: selected.metrics.renderable ? null : selected.reason
  };
  const baselineComparison = buildBaselineComparison(selected);
  const viewerCompatibility: ViewerCompatibility = {
    webTextureLimit: WEB_TEXTURE_MAX_SIDE,
    maxTextureSide: selected.metrics.maxTextureSide,
    usesWebSafeTextures: selected.id === "faithful-web" || selected.metrics.webSafe,
    faithfulRenderable: selected.metrics.renderable,
    fallbackReason: baselineComparison.baselineCompatible ? null : baselineComparison.reasons.join(" ")
  };

  const decisionReason = selected.id === "splat"
    ? "Selecionado Gaussian Splatting como reconstrucao fiel final: viewer local renderizavel disponivel."
    : selected.id === "faithful-web"
    ? "Selecionado faithful-web: textura capada para WebGL sem alterar os originais do ZIP."
    : selected.reason ?? `Selecionado ${selected.label} por ser o candidato seguro mais forte.`;

  const textureReportPath = join(input.modelDir, "texture-report.json");
  const visualReportPath = join(input.modelDir, "visual-report.json");
  await writeFile(
    textureReportPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        selectedCandidate: selectedCandidateId,
        textureStats,
        interiorVolumeStats: input.interiorVolumeStats ?? null,
        atlasStats: input.atlasStats,
        candidates: markedCandidates
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    visualReportPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        selectedCandidate: selectedCandidateId,
        renderability,
        baselineComparison,
        screenshots: []
      },
      null,
      2
    ),
    "utf8"
  );

  return {
    candidates: markedCandidates,
    selectedCandidate: selectedCandidateId,
    selectedMesh,
    selectedSplat,
    textureStats,
    holeStats,
    renderability,
    baselineComparison,
    viewerCompatibility,
    textureReportPath,
    visualReportPath,
    decisionReason
  };
}
