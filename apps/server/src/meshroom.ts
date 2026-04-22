import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { workspaceRoot } from "./config.js";
import type { PipelineProfile, ResourceBudget, SceneType } from "./types.js";

const commonCandidates = [
  join(workspaceRoot, "meshroom_batch.exe"),
  join(workspaceRoot, "Meshroom", "meshroom_batch.exe"),
  "C:/Program Files/Meshroom/meshroom_batch.exe",
  "C:/Program Files/Meshroom/Meshroom-2023.3.0/meshroom_batch.exe",
  "C:/Program Files/Meshroom/2023.3.0/meshroom_batch.exe",
  "C:/Users/Public/Meshroom/meshroom_batch.exe"
];

export interface MeshroomPreset {
  id: SceneType;
  title: string;
  tutorial: string[];
}

interface MeshroomPipelineNode {
  nodeType?: string;
  inputs?: Record<string, unknown>;
  internalInputs?: Record<string, unknown>;
  [key: string]: unknown;
}

interface MeshroomPipelineHeader {
  releaseVersion?: string;
  fileVersion?: string;
  template?: boolean;
  nodesVersions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface MeshroomPipelineDocument {
  header?: MeshroomPipelineHeader;
  graph: Record<string, MeshroomPipelineNode>;
}

interface SceneQualityTuning {
  describerPreset: "normal" | "high" | "ultra";
  describerQuality: "normal" | "high" | "ultra";
  imageMatchingMethod: "Exhaustive" | "VocabularyTree" | "SequentialAndVocabularyTree";
  imageMatchingMinNbImages: number;
  imageMatchingNbMatches: number;
  imageMatchingNbNeighbors: number;
  featureMatchingGuided: boolean;
  featureMatchingCross: boolean;
  sfmFilterTrackForks: boolean;
  sfmMinInputTrackLength: number;
  sfmMinObservationsForTriangulation: number;
  depthMapDownscale: 1 | 2;
  depthMapMaxTCams: number;
  depthMapMinViewAngle: number;
  depthMapMaxViewAngle: number;
  depthFilterMinConsistentCams: number;
  meshingMaxInputPoints: number;
  meshingMaxPoints: number;
  meshingMinStep: 1 | 2;
  meshKeepLargestOnly: boolean;
  textureSide: 8192 | 16384;
  textureDownscale: 1 | 2;
  texturingMultiBandDownscale: number;
  texturingFillHoles: boolean;
  texturingBestScoreThreshold: number;
}

const qualityTuningByScene: Record<PipelineProfile, Record<SceneType, SceneQualityTuning>> = {
  quality: {
  object: {
    describerPreset: "ultra",
    describerQuality: "ultra",
    imageMatchingMethod: "Exhaustive",
    imageMatchingMinNbImages: 0,
    imageMatchingNbMatches: 0,
    imageMatchingNbNeighbors: 0,
    featureMatchingGuided: true,
    featureMatchingCross: false,
    sfmFilterTrackForks: true,
    sfmMinInputTrackLength: 3,
    sfmMinObservationsForTriangulation: 3,
    depthMapDownscale: 1,
    depthMapMaxTCams: 10,
    depthMapMinViewAngle: 2,
    depthMapMaxViewAngle: 70,
    depthFilterMinConsistentCams: 3,
    meshingMaxInputPoints: 80_000_000,
    meshingMaxPoints: 12_000_000,
    meshingMinStep: 1,
    meshKeepLargestOnly: true,
    textureSide: 8192,
    textureDownscale: 1,
    texturingMultiBandDownscale: 2,
    texturingFillHoles: true,
    texturingBestScoreThreshold: 0.05
  },
  interior: {
    describerPreset: "ultra",
    describerQuality: "ultra",
    imageMatchingMethod: "Exhaustive",
    imageMatchingMinNbImages: 0,
    imageMatchingNbMatches: 0,
    imageMatchingNbNeighbors: 0,
    featureMatchingGuided: true,
    featureMatchingCross: false,
    sfmFilterTrackForks: true,
    sfmMinInputTrackLength: 3,
    sfmMinObservationsForTriangulation: 3,
    depthMapDownscale: 1,
    depthMapMaxTCams: 10,
    depthMapMinViewAngle: 2,
    depthMapMaxViewAngle: 70,
    depthFilterMinConsistentCams: 2,
    meshingMaxInputPoints: 85_000_000,
    meshingMaxPoints: 10_000_000,
    meshingMinStep: 1,
    meshKeepLargestOnly: false,
    textureSide: 8192,
    textureDownscale: 1,
    texturingMultiBandDownscale: 2,
    texturingFillHoles: true,
    texturingBestScoreThreshold: 0.08
  },
  exterior: {
    describerPreset: "high",
    describerQuality: "high",
    imageMatchingMethod: "VocabularyTree",
    imageMatchingMinNbImages: 20,
    imageMatchingNbMatches: 80,
    imageMatchingNbNeighbors: 15,
    featureMatchingGuided: true,
    featureMatchingCross: false,
    sfmFilterTrackForks: true,
    sfmMinInputTrackLength: 3,
    sfmMinObservationsForTriangulation: 3,
    depthMapDownscale: 1,
    depthMapMaxTCams: 10,
    depthMapMinViewAngle: 2,
    depthMapMaxViewAngle: 70,
    depthFilterMinConsistentCams: 3,
    meshingMaxInputPoints: 90_000_000,
    meshingMaxPoints: 10_000_000,
    meshingMinStep: 1,
    meshKeepLargestOnly: false,
    textureSide: 16384,
    textureDownscale: 1,
    texturingMultiBandDownscale: 2,
    texturingFillHoles: true,
    texturingBestScoreThreshold: 0.05
  }
  },
  safe: {
    object: {
      describerPreset: "high",
      describerQuality: "high",
      imageMatchingMethod: "Exhaustive",
      imageMatchingMinNbImages: 0,
      imageMatchingNbMatches: 0,
      imageMatchingNbNeighbors: 0,
      featureMatchingGuided: true,
      featureMatchingCross: false,
      sfmFilterTrackForks: true,
      sfmMinInputTrackLength: 3,
      sfmMinObservationsForTriangulation: 3,
      depthMapDownscale: 2,
      depthMapMaxTCams: 8,
      depthMapMinViewAngle: 2,
      depthMapMaxViewAngle: 70,
      depthFilterMinConsistentCams: 2,
      meshingMaxInputPoints: 30_000_000,
      meshingMaxPoints: 4_000_000,
      meshingMinStep: 2,
      meshKeepLargestOnly: true,
      textureSide: 8192,
      textureDownscale: 1,
      texturingMultiBandDownscale: 4,
      texturingFillHoles: true,
      texturingBestScoreThreshold: 0.12
    },
    interior: {
      describerPreset: "high",
      describerQuality: "high",
      imageMatchingMethod: "Exhaustive",
      imageMatchingMinNbImages: 0,
      imageMatchingNbMatches: 0,
      imageMatchingNbNeighbors: 0,
      featureMatchingGuided: true,
      featureMatchingCross: false,
      sfmFilterTrackForks: true,
      sfmMinInputTrackLength: 3,
      sfmMinObservationsForTriangulation: 3,
      depthMapDownscale: 2,
      depthMapMaxTCams: 8,
      depthMapMinViewAngle: 2,
      depthMapMaxViewAngle: 70,
      depthFilterMinConsistentCams: 2,
      meshingMaxInputPoints: 32_000_000,
      meshingMaxPoints: 4_500_000,
      meshingMinStep: 2,
      meshKeepLargestOnly: false,
      textureSide: 8192,
      textureDownscale: 1,
      texturingMultiBandDownscale: 2,
      texturingFillHoles: true,
      texturingBestScoreThreshold: 0.1
    },
    exterior: {
      describerPreset: "high",
      describerQuality: "high",
      imageMatchingMethod: "VocabularyTree",
      imageMatchingMinNbImages: 20,
      imageMatchingNbMatches: 60,
      imageMatchingNbNeighbors: 12,
      featureMatchingGuided: true,
      featureMatchingCross: false,
      sfmFilterTrackForks: true,
      sfmMinInputTrackLength: 3,
      sfmMinObservationsForTriangulation: 3,
      depthMapDownscale: 2,
      depthMapMaxTCams: 8,
      depthMapMinViewAngle: 2,
      depthMapMaxViewAngle: 70,
      depthFilterMinConsistentCams: 2,
      meshingMaxInputPoints: 35_000_000,
      meshingMaxPoints: 4_500_000,
      meshingMinStep: 2,
      meshKeepLargestOnly: false,
      textureSide: 8192,
      textureDownscale: 1,
      texturingMultiBandDownscale: 4,
      texturingFillHoles: true,
      texturingBestScoreThreshold: 0.12
    }
  }
};

export const meshroomPresets: Record<SceneType, MeshroomPreset> = {
  object: {
    id: "object",
    title: "Objeto",
    tutorial: [
      "Capture 40 a 120 fotos ao redor do objeto, com 70% a 80% de sobreposicao.",
      "Varie a altura em 2 ou 3 aneis para pegar topo e laterais.",
      "Evite vidro, metal muito reflexivo e fundos sem textura."
    ]
  },
  interior: {
    id: "interior",
    title: "Interior",
    tutorial: [
      "Capture 80 a 250 fotos, percorrendo paredes, cantos e pontos centrais.",
      "Mantenha iluminacao constante e evite flash ou sombras mudando.",
      "Inclua referencias com textura, como moveis, portas e tomadas."
    ]
  },
  exterior: {
    id: "exterior",
    title: "Exterior",
    tutorial: [
      "Capture 100 a 300 fotos com alta sobreposicao e distancia relativamente constante.",
      "Prefira luz difusa e reduza areas de ceu puro no enquadramento.",
      "Garanta cobertura completa das fachadas e elementos principais."
    ]
  }
};

const OBJECT_PIPELINE_FORBIDDEN_NODE_NAMES = new Set(["ImageDetectionPrompt_1", "ImageSegmentationBox_1"]);
const OBJECT_PIPELINE_FORBIDDEN_NODE_TYPES = new Set(["ImageDetectionPrompt", "ImageSegmentationBox"]);
const REMOVE_VALUE = Symbol("remove-pipeline-value");

function applyResourceBudgetToTuning(
  tuning: SceneQualityTuning,
  sceneType: SceneType,
  resourceBudget: ResourceBudget | null
): SceneQualityTuning {
  if (sceneType !== "interior" || !resourceBudget) {
    return tuning;
  }

  const budgeted = { ...tuning };
  budgeted.depthMapDownscale = Math.max(tuning.depthMapDownscale, resourceBudget.meshroomDepthMapDownscale) as 1 | 2;
  budgeted.depthMapMaxTCams = Math.min(tuning.depthMapMaxTCams, resourceBudget.meshroomDepthMapMaxTCams);

  if (resourceBudget.meshingScale < 1) {
    budgeted.meshingMaxInputPoints = Math.max(12_000_000, Math.floor(tuning.meshingMaxInputPoints * resourceBudget.meshingScale));
    budgeted.meshingMaxPoints = Math.max(1_800_000, Math.floor(tuning.meshingMaxPoints * resourceBudget.meshingScale));
  }

  return budgeted;
}

async function isAccessible(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function findWorkspaceMeshroomCandidates(): Promise<string[]> {
  const meshroomRoot = join(workspaceRoot, "Meshroom");
  try {
    const entries = await readdir(meshroomRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(meshroomRoot, entry.name, "meshroom_batch.exe"));
  } catch {
    return [];
  }
}

export async function resolveMeshroomExecutable(inputPath: string | null): Promise<string | null> {
  const workspaceCandidates = await findWorkspaceMeshroomCandidates();
  const candidates = [
    inputPath,
    inputPath ? join(inputPath, "meshroom_batch.exe") : null,
    inputPath ? join(inputPath, "Meshroom.exe") : null,
    ...workspaceCandidates,
    ...commonCandidates
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const normalized = resolve(candidate);
    if (!(await isAccessible(normalized))) {
      continue;
    }

    if (basename(normalized).toLowerCase() === "meshroom.exe") {
      const siblingBatch = join(dirname(normalized), "meshroom_batch.exe");
      if (await isAccessible(siblingBatch)) {
        return siblingBatch;
      }
      continue;
    }

    if (basename(normalized).toLowerCase() === "meshroom_batch.exe") {
      return normalized;
    }
  }

  return null;
}

export function isSupportedImageFile(fileName: string): boolean {
  return [".jpg", ".jpeg", ".png"].includes(extname(fileName).toLowerCase());
}

function getOfficialPipelineName(sceneType: SceneType): string {
  return sceneType === "object" ? "photogrammetryObject.mg" : "photogrammetry.mg";
}

function getCustomPipelinePath(sceneType: SceneType, profile: PipelineProfile): string {
  return join(workspaceRoot, "pipelines", `${sceneType}-${profile}-web.mg`);
}

function removeForbiddenReferences(value: unknown, removedNodeNames: Set<string>): unknown {
  if (typeof value === "string") {
    for (const nodeName of removedNodeNames) {
      if (value.includes(`{${nodeName}.`)) {
        return REMOVE_VALUE;
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value
      .map((entry) => removeForbiddenReferences(entry, removedNodeNames))
      .filter((entry) => entry !== REMOVE_VALUE);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const next: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    const sanitized = removeForbiddenReferences(nestedValue, removedNodeNames);
    if (sanitized !== REMOVE_VALUE) {
      next[key] = sanitized;
    }
  }
  return next;
}

function collectForbiddenReferences(
  value: unknown,
  removedNodeNames: Set<string>,
  path: string,
  violations: string[]
): void {
  if (typeof value === "string") {
    for (const nodeName of removedNodeNames) {
      if (value.includes(`{${nodeName}.`)) {
        violations.push(`${path} still references ${nodeName}`);
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      collectForbiddenReferences(entry, removedNodeNames, `${path}[${index}]`, violations);
    });
    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    collectForbiddenReferences(nestedValue, removedNodeNames, `${path}.${key}`, violations);
  }
}

function sanitizeObjectPipeline(pipeline: MeshroomPipelineDocument): MeshroomPipelineDocument {
  const removedNodeNames = new Set<string>();

  for (const [nodeName, node] of Object.entries(pipeline.graph)) {
    if (OBJECT_PIPELINE_FORBIDDEN_NODE_NAMES.has(nodeName) || OBJECT_PIPELINE_FORBIDDEN_NODE_TYPES.has(node.nodeType ?? "")) {
      removedNodeNames.add(nodeName);
      delete pipeline.graph[nodeName];
    }
  }

  if (pipeline.header?.nodesVersions) {
    for (const forbiddenType of OBJECT_PIPELINE_FORBIDDEN_NODE_TYPES) {
      delete pipeline.header.nodesVersions[forbiddenType];
    }
  }

  for (const [nodeName, node] of Object.entries(pipeline.graph)) {
    pipeline.graph[nodeName] = removeForbiddenReferences(node, removedNodeNames) as MeshroomPipelineNode;
  }

  const prepareDense = pipeline.graph.PrepareDenseScene_1?.inputs;
  if (prepareDense) {
    delete prepareDense.masksFolders;
  }

  return pipeline;
}

export function validateCustomPipelineDocument(
  sceneType: SceneType,
  pipeline: MeshroomPipelineDocument
): void {
  if (sceneType !== "object") {
    return;
  }

  const violations: string[] = [];
  const removedNodeNames = new Set<string>();

  for (const [nodeName, node] of Object.entries(pipeline.graph)) {
    if (OBJECT_PIPELINE_FORBIDDEN_NODE_NAMES.has(nodeName)) {
      violations.push(`graph still contains forbidden node ${nodeName}`);
      removedNodeNames.add(nodeName);
    }
    if (OBJECT_PIPELINE_FORBIDDEN_NODE_TYPES.has(node.nodeType ?? "")) {
      violations.push(`graph still contains forbidden nodeType ${node.nodeType}`);
    }
  }

  if (pipeline.header?.nodesVersions) {
    for (const forbiddenType of OBJECT_PIPELINE_FORBIDDEN_NODE_TYPES) {
      if (forbiddenType in pipeline.header.nodesVersions) {
        violations.push(`header.nodesVersions still contains ${forbiddenType}`);
      }
    }
  }

  if (pipeline.graph.PrepareDenseScene_1?.inputs?.masksFolders) {
    violations.push("PrepareDenseScene_1.inputs.masksFolders still exists");
  }

  for (const [nodeName, node] of Object.entries(pipeline.graph)) {
    collectForbiddenReferences(node, removedNodeNames, `graph.${nodeName}`, violations);
  }

  if (violations.length > 0) {
    throw new Error(`Pipeline object invalido: ${violations.join("; ")}`);
  }
}

export function createCustomPipelineDocument(
  source: string | MeshroomPipelineDocument,
  sceneType: SceneType,
  profile: PipelineProfile,
  resourceBudget: ResourceBudget | null = null
): MeshroomPipelineDocument {
  const tuning = applyResourceBudgetToTuning(qualityTuningByScene[profile][sceneType], sceneType, resourceBudget);
  const pipeline = typeof source === "string"
    ? (JSON.parse(source) as MeshroomPipelineDocument)
    : structuredClone(source);

  const featureExtraction = pipeline.graph.FeatureExtraction_1?.inputs;
  if (featureExtraction) {
    featureExtraction.describerPreset = tuning.describerPreset;
    featureExtraction.describerQuality = tuning.describerQuality;
  }

  const imageMatching = pipeline.graph.ImageMatching_1?.inputs;
  if (imageMatching) {
    imageMatching.method = tuning.imageMatchingMethod;
    imageMatching.minNbImages = tuning.imageMatchingMinNbImages;
    imageMatching.nbMatches = tuning.imageMatchingNbMatches;
    imageMatching.nbNeighbors = tuning.imageMatchingNbNeighbors;
  }

  const featureMatching = pipeline.graph.FeatureMatching_1?.inputs;
  if (featureMatching) {
    featureMatching.guidedMatching = tuning.featureMatchingGuided;
    featureMatching.crossMatching = tuning.featureMatchingCross;
  }

  const depthMap = pipeline.graph.DepthMap_1?.inputs;
  if (depthMap) {
    depthMap.downscale = tuning.depthMapDownscale;
    depthMap.maxTCams = tuning.depthMapMaxTCams;
    depthMap.minViewAngle = tuning.depthMapMinViewAngle;
    depthMap.maxViewAngle = tuning.depthMapMaxViewAngle;
    depthMap.refineScale = 1;
    depthMap.refineEnabled = true;
    depthMap.colorOptimizationEnabled = true;
  }

  const depthMapFilter = pipeline.graph.DepthMapFilter_1?.inputs;
  if (depthMapFilter) {
    depthMapFilter.minNumOfConsistentCams = tuning.depthFilterMinConsistentCams;
    depthMapFilter.minNumOfConsistentCamsWithLowSimilarity =
      sceneType === "interior"
        ? Math.max(tuning.depthFilterMinConsistentCams + 1, 3)
        : Math.max(tuning.depthFilterMinConsistentCams + 1, 4);
  }

  const structureFromMotion = pipeline.graph.StructureFromMotion_1?.inputs;
  if (structureFromMotion) {
    structureFromMotion.filterTrackForks = tuning.sfmFilterTrackForks;
    structureFromMotion.minInputTrackLength = tuning.sfmMinInputTrackLength;
    structureFromMotion.minNumberOfObservationsForTriangulation = tuning.sfmMinObservationsForTriangulation;
    structureFromMotion.useAutoTransform = false;
  }

  const meshing = pipeline.graph.Meshing_1?.inputs;
  if (meshing) {
    meshing.maxInputPoints = tuning.meshingMaxInputPoints;
    meshing.maxPoints = tuning.meshingMaxPoints;
    meshing.minStep = tuning.meshingMinStep;
  }

  const smoothingByScene: Record<string, number> = { object: 5, interior: 4, exterior: 4 };
  const meshFiltering = pipeline.graph.MeshFiltering_1?.inputs;
  if (meshFiltering) {
    meshFiltering.keepLargestMeshOnly = tuning.meshKeepLargestOnly;
    meshFiltering.smoothingIterations = smoothingByScene[sceneType] ?? 4;
    meshFiltering.filterLargeTrianglesFactor = 60;
  }

  const texturing = pipeline.graph.Texturing_1?.inputs;
  if (texturing) {
    texturing.outputMeshFileType = "obj";
    texturing.textureSide = tuning.textureSide;
    texturing.downscale = tuning.textureDownscale;
    texturing.useUDIM = false;
    texturing.fillHoles = tuning.texturingFillHoles;
    texturing.multiBandDownscale = tuning.texturingMultiBandDownscale;
    texturing.bestScoreThreshold = tuning.texturingBestScoreThreshold;
    texturing.correctEV = true;
    texturing.useScore = true;
    texturing.colorMapping = {
      enable: true,
      colorMappingFileType: "png"
    };
  }

  if (sceneType === "object") {
    sanitizeObjectPipeline(pipeline);
  }

  validateCustomPipelineDocument(sceneType, pipeline);
  return pipeline;
}

async function ensureCustomPipeline(
  sceneType: SceneType,
  executable: string,
  profile: PipelineProfile,
  resourceBudget: ResourceBudget | null
): Promise<string> {
  const shareDir = join(dirname(executable), "aliceVision", "share", "meshroom");
  const sourcePath = join(shareDir, getOfficialPipelineName(sceneType));
  const targetPath = getCustomPipelinePath(sceneType, profile);

  const raw = await readFile(sourcePath, "utf8");
  const pipeline = createCustomPipelineDocument(raw, sceneType, profile, resourceBudget);

  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, JSON.stringify(pipeline, null, 2), "utf8");
  return targetPath;
}

export async function buildMeshroomArgs(
  inputDir: string,
  outputDir: string,
  sceneType: SceneType,
  executable: string,
  profile: PipelineProfile = "quality",
  resourceBudget: ResourceBudget | null = null
): Promise<string[]> {
  const pipelinePath = await ensureCustomPipeline(sceneType, executable, profile, resourceBudget);
  return [
    "--input",
    inputDir,
    "--output",
    outputDir,
    "--save",
    join(outputDir, "project.mg"),
    "--pipeline",
    pipelinePath
  ];
}
