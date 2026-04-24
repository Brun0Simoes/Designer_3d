export type SceneType = "object" | "interior" | "exterior";
export type PipelineProfile = "quality" | "safe";
export type DiagnosticSeverity = "info" | "warning" | "error";
export type FaithfulAssetType = "mesh" | "splat";
export type FrameClassification = "neutral" | "upward" | "downward" | "auxiliary";
export type FrameProcessingDecision = "kept" | "auxiliary" | "discarded";
export type PublishMode = "final" | "best-effort" | "rejected";
export type ConfidenceLabel = "alta" | "media" | "baixa";
export type ArtifactCandidateId = "meshroom-baseline" | "faithful-clean" | "faithful-web" | "splat";

export type JobStatus =
  | "queued"
  | "validating"
  | "running"
  | "exporting"
  | "completed"
  | "rejected"
  | "failed"
  | "cancelled";

export interface AppSettings {
  meshroomExecutable: string | null;
  updatedAt: string;
}

export interface RouteInfo {
  label: string;
  url: string;
  available: boolean;
  detail: string;
}

export interface TailscaleInfo {
  installed: boolean;
  authenticated: boolean;
  backendState: string | null;
  magicDnsName: string | null;
  url: string | null;
  serveProxyTarget: string | null;
  available: boolean;
  detail: string;
  conflict: boolean;
}

export interface SystemStatus {
  app: {
    port: number;
    localUrl: string;
  };
  host: {
    os: string;
    release: string;
    arch: string;
    hostname: string;
    cpuModel: string;
    logicalCores: number;
    totalMemoryGb: number;
    freeMemoryGb: number;
    freeDiskGb: number | null;
  };
  gpu: {
    name: string | null;
    memoryGb: number | null;
    detail: string;
  };
  meshroom: {
    configuredPath: string | null;
    resolvedExecutable: string | null;
    available: boolean;
    detail: string;
  };
  faithfulBackend: {
    python: string | null;
    trainScript: string | null;
    viewerBinary: string | null;
    available: boolean;
    detail: string;
  };
  tailscale: TailscaleInfo;
  routes: RouteInfo[];
}

export interface UploadImage {
  originalName: string;
  storedName: string;
  relativePath: string;
}

export interface CaptureImage {
  id: string;
  originalName: string;
  storedName: string;
  relativePath: string;
  url: string;
  createdAt: string;
}

export type CaptureSessionStatus = "draft" | "processing" | "converted";

export interface CaptureSessionRecord {
  id: string;
  name: string;
  sceneType: SceneType;
  status: CaptureSessionStatus;
  createdAt: string;
  updatedAt: string;
  inputDir: string;
  images: CaptureImage[];
  generatedJobId: string | null;
}

export interface JobManifest {
  type: "obj";
  faithfulAsset: FaithfulAsset;
  realAsset: MeshAsset;
  cleanAsset: CleanAsset;
  artifactCandidates: ArtifactCandidate[];
  selectedCandidate: ArtifactCandidateId;
  qualityReportUrl: string;
  textureReportUrl: string | null;
  visualReportUrl: string | null;
  viewerCompatibility: ViewerCompatibility;
  referenceFrame: ReferenceFrame | null;
  publishMode: PublishMode;
  confidenceLabel: ConfidenceLabel;
  objUrl: string;
  mtlUrl: string | null;
  glbUrl: string | null;
  downloadUrl: string;
  structuredSceneUrl: string | null;
  surfaceCloudUrl: string | null;
  generatedAt: string;
  fileName: string;
}

export interface MeshAsset {
  type: "mesh";
  objUrl: string;
  mtlUrl: string | null;
  glbUrl: string | null;
  fileName: string;
}

export interface SplatAsset {
  type: "splat";
  splatUrl: string;
  previewImageUrl: string | null;
  viewerUrl: string | null;
  fallbackMesh: MeshAsset | null;
}

export type FaithfulAsset = MeshAsset | SplatAsset;

export interface CleanAsset {
  glbUrl: string | null;
  structuredSceneUrl: string | null;
  fileName: string | null;
}

export interface ArtifactCandidateMetrics {
  faces: number;
  texturedFaces: number;
  interiorFaces: number;
  exteriorFaces: number;
  textureCount: number;
  maxTextureSide: number;
  largestTextureBytes: number;
  webSafe: boolean;
  renderable: boolean;
  score: number;
}

export interface ArtifactCandidate {
  id: ArtifactCandidateId;
  label: string;
  type: FaithfulAssetType;
  selected: boolean;
  publishable: boolean;
  reason: string | null;
  metrics: ArtifactCandidateMetrics;
}

export interface ViewerCompatibility {
  webTextureLimit: number;
  maxTextureSide: number;
  usesWebSafeTextures: boolean;
  faithfulRenderable: boolean;
  fallbackReason: string | null;
}

export interface DiagnosticIssue {
  id: string;
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  fileName: string | null;
  suggestion: string | null;
}

export interface FlaggedPhoto {
  fileName: string;
  originalName: string;
  width: number;
  height: number;
  megapixels: number;
  brightness: number;
  contrast: number;
  sharpness: number;
  duplicateOf: string | null;
  reasons: string[];
}

export interface ProcessedFrame {
  fileName: string;
  originalName: string;
  width: number;
  height: number;
  megapixels: number;
  brightness: number;
  contrast: number;
  sharpness: number;
  classification: FrameClassification;
  decision: FrameProcessingDecision;
  isAnchor: boolean;
  floorCoverage: number;
  ceilingCoverage: number;
  reflectionScore: number;
  occlusionScore: number;
  reasons: string[];
}

export interface ResourceBudget {
  mode: "maximo-noturno";
  logicalThreads: number;
  cpuThreads: number;
  totalRamGb: number;
  freeRamGb: number;
  ramCapGb: number;
  gpuName: string | null;
  totalVramGb: number | null;
  freeVramGb: number | null;
  vramCapGb: number | null;
  diskFreeGb: number | null;
  diskReserveGb: number;
  colmapMaxImageSize: number;
  colmapFallbackMaxImageSizes: number[];
  meshroomDepthMapDownscale: 1 | 2;
  meshroomDepthMapMaxTCams: number;
  meshingScale: number;
}

export interface HardwareDowngrade {
  stage: "colmap" | "meshroom" | "meshing" | "splat";
  from: string;
  to: string;
  reason: string;
  at: string;
}

export interface ChunkMetric {
  index: number;
  startFrame: string;
  endFrame: string;
  inputImages: number;
  registeredImages: number;
  registeredRatio: number;
  pointCount: number;
  meanReprojectionError: number | null;
  valid: boolean;
  reason: string | null;
  plan?: string;
  salvageable?: boolean;
}

export interface ChunkStats {
  chunkSize: number;
  overlap: number;
  totalChunks: number;
  validChunks: number;
  invalidChunks: number;
  validRatio: number;
  mergedFrames: number;
  coveredImageRatio?: number;
  salvageableChunks?: number;
  salvageableFrames?: number;
  salvageableImageRatio?: number;
  chunks: ChunkMetric[];
}

export interface PipelinePolicySnapshot {
  version: string;
  mode: "maximo-noturno";
  thresholds: {
    photo: {
      minCoverage: number;
      minOverlap: number;
      minSequence: number;
      maxBadFrameRatio: number;
    };
    chunk: {
      minRegisteredRatio: number;
      minPointCount: number;
      maxReprojectionError: number;
      minValidChunkRatio: number;
    };
    colmapFinal: {
      minRegisteredRatio: number;
      maxReprojectionError: number;
      minPointCount: number;
      minTrackLength: number;
      minMeanObservations: number;
    };
    bestEffort: {
      minRegisteredRatio: number;
      maxReprojectionError: number;
      minPointCount: number;
      minMeanObservations: number;
      minReferenceFrameConfidence: number;
    };
    referenceFrame: {
      finalConfidence: number;
      bestEffortConfidence: number;
    };
  };
  resourceBudget: ResourceBudget | null;
  effectiveProfile: PipelineProfile | null;
  downgrades: HardwareDowngrade[];
}

export interface TextureStats {
  textureCount: number;
  maxTextureSide: number;
  largestTextureBytes: number;
  webAtlasCount: number;
  webMaxTextureSide: number;
  interiorFaceCoverage: number;
  exteriorNeutralizedFaces: number;
  exteriorTextureLeakRatio: number;
  seamScore: number;
}

export interface InteriorVolumeStats {
  source: "meshroom-cameras" | "fallback";
  cameraCount: number;
  totalFaces: number;
  volumeInteriorFaces: number;
  cameraVisibleInteriorFaces: number;
  ambiguousInteriorFaces: number;
  exteriorShellFaces: number;
  interiorTextureCoverage: number;
  exteriorTextureLeakRatio: number;
}

export interface AtlasStats {
  generatedAtlases: number;
  maxAtlasSide: number;
  downscaledTextures: number;
  preservedOriginalTextures: number;
}

export interface HoleStats {
  estimatedHoleRatio: number;
  removedComponents: number;
  removedFaces: number;
  largeHoleRisk: boolean;
}

export interface RenderabilityReport {
  faithfulNonEmpty: boolean;
  selectedNonEmpty: boolean;
  checkedAt: string | null;
  reason: string | null;
}

export interface BaselineComparison {
  baselineId: string;
  baselineProfile: "teste8-compatible";
  selectedCandidate: ArtifactCandidateId;
  baselineCompatible: boolean;
  regressionRisk: "low" | "medium" | "high";
  reasons: string[];
}

export interface AnchorLoopStats {
  strategy: string;
  loopClosureEnabled: boolean;
  transitiveMatchingEnabled: boolean;
  customAnchorPairs: number;
}

export interface JobDiagnostics {
  sceneType: SceneType;
  qualityScore: number;
  reportUrl: string | null;
  attemptedProfiles: PipelineProfile[];
  activeProfile: PipelineProfile | null;
  recommendedMinimumImages: number;
  summary: {
    totalImages: number;
    analyzedImages: number;
    averageMegapixels: number;
    blurryImages: number;
    darkImages: number;
    lowContrastImages: number;
    lowResolutionImages: number;
    duplicateImages: number;
    normalizedImages: number;
    coverageScore: number;
    overlapScore: number;
    sequenceScore: number;
    keptImages: number;
    auxiliaryImages: number;
    discardedImages: number;
    neutralFrameScore: number;
    upwardFrameScore: number;
    downwardFrameScore: number;
    anchorContinuityScore: number;
    reflectionPenalty: number;
    occlusionPenalty: number;
  };
  issues: DiagnosticIssue[];
  recommendations: string[];
  flaggedPhotos: FlaggedPhoto[];
  frames: ProcessedFrame[];
  framesUsedInSparse: string[];
  framesUsedInDense: string[];
  resourceBudget: ResourceBudget | null;
  policyVersion: string;
  policySnapshot: PipelinePolicySnapshot | null;
  chunkStats: ChunkStats | null;
  mergeConfidence: number;
  publishMode: PublishMode;
  confidenceLabel: ConfidenceLabel;
  hardwareDowngrades: HardwareDowngrade[];
  textureStats: TextureStats | null;
  atlasStats: AtlasStats | null;
  interiorFaceCoverage: number;
  exteriorNeutralizedFaces: number;
  seamScore: number;
  holeStats: HoleStats | null;
  renderability: RenderabilityReport;
  baselineComparison: BaselineComparison | null;
  colmapMatchStrategy: string | null;
  anchorLoopStats: AnchorLoopStats | null;
  candidateDecisionReason: string | null;
  failureCategory: string | null;
  failureReason: string | null;
  colmap: {
    backend: "pycolmap" | null;
    available: boolean;
    inputImages: number;
    registeredImages: number;
    registeredRatio: number;
    pointCount: number;
    meanReprojectionError: number | null;
    meanTrackLength: number | null;
    meanObservationsPerRegImage: number | null;
    sparsePath: string | null;
    reason: string | null;
  };
  geometry: {
    referenceFrameConfidence: number;
    removedComponents: number;
    removedFaces: number;
    interiorVolumeStats: InteriorVolumeStats | null;
  };
  fallbacks: {
    pipeline: string | null;
    faithful: string | null;
  };
}

export interface StructuredWallOpening {
  start: number;
  end: number;
  bottom: number;
  top: number;
}

export interface StructuredScenePoint {
  x: number;
  z: number;
}

export interface StructuredSceneFloorNode {
  id: string;
  type: "floor";
  x: number;
  z: number;
  width: number;
  depth: number;
  y: number;
  thickness: number;
  confidence: number;
}

export interface StructuredSceneCeilingNode {
  id: string;
  type: "ceiling";
  x: number;
  z: number;
  width: number;
  depth: number;
  y: number;
  height: number;
  confidence: number;
}

export interface StructuredSceneWallNode {
  id: string;
  type: "wall";
  from: StructuredScenePoint;
  to: StructuredScenePoint;
  bottom: number;
  height: number;
  thickness: number;
  openings: StructuredWallOpening[];
  confidence: number;
}

export interface StructuredSceneBlockNode {
  id: string;
  type: "block";
  x: number;
  z: number;
  width: number;
  depth: number;
  y: number;
  height: number;
  confidence: number;
}

export interface ReferenceFrame {
  dominantAngle: number;
  floorY: number;
  ceilingY: number;
  roomHeight: number;
  source: "dominant-plane" | "mesh-bounds";
  confidence: number;
}

export type StructuredSceneNode =
  | StructuredSceneFloorNode
  | StructuredSceneCeilingNode
  | StructuredSceneWallNode
  | StructuredSceneBlockNode;

export interface StructuredSceneDocument {
  version: 2;
  kind: "structured-scene";
  sceneType: SceneType;
  generatedAt: string;
  referenceFrame: ReferenceFrame;
  stats: {
    sampleCount: number;
    dominantAngle: number;
    floorY: number;
    ceilingY: number;
    roomHeight: number;
    roomSize: number;
    gridDivisions: number;
    openingCount: number;
    removedComponents: number;
    removedFaces: number;
  };
  nodes: StructuredSceneNode[];
}

export interface JobProgress {
  percent: number;
  completedSteps: number;
  totalSteps: number;
  activeStep: number;
}

export interface JobRecord {
  id: string;
  name: string;
  sceneType: SceneType;
  status: JobStatus;
  currentStage: string;
  progress: JobProgress;
  imageCount: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  logs: string[];
  inputDir: string;
  workspaceDir: string;
  artifactsDir: string;
  uploadImages: UploadImage[];
  diagnostics: JobDiagnostics | null;
  manifest: JobManifest | null;
  zipPath: string | null;
}

export interface JobEvent {
  type: "job";
  job: JobRecord;
}
