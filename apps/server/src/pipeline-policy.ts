import type {
  ConfidenceLabel,
  JobDiagnostics,
  PipelinePolicySnapshot,
  PublishMode,
  ReferenceFrame,
  ResourceBudget,
  SceneType
} from "./types.js";

export const INTERIOR_POLICY_VERSION = "interior-niantic-like-max-night-v2";

export const interiorPolicyThresholds: PipelinePolicySnapshot["thresholds"] = {
  photo: {
    minCoverage: 72,
    minOverlap: 68,
    minSequence: 72,
    maxBadFrameRatio: 0.12
  },
  chunk: {
    minRegisteredRatio: 0.7,
    minPointCount: 2000,
    maxReprojectionError: 1.5,
    minValidChunkRatio: 0.7
  },
  colmapFinal: {
    minRegisteredRatio: 0.88,
    maxReprojectionError: 1.4,
    minPointCount: 15000,
    minTrackLength: 3,
    minMeanObservations: 550
  },
  bestEffort: {
    minRegisteredRatio: 0.72,
    maxReprojectionError: 1.6,
    minPointCount: 12000,
    minMeanObservations: 420,
    minReferenceFrameConfidence: 0.75
  },
  referenceFrame: {
    finalConfidence: 0.8,
    bestEffortConfidence: 0.75
  }
};

export function createPolicySnapshot(resourceBudget: ResourceBudget | null): PipelinePolicySnapshot {
  return {
    version: INTERIOR_POLICY_VERSION,
    mode: "maximo-noturno",
    thresholds: interiorPolicyThresholds,
    resourceBudget,
    effectiveProfile: null,
    downgrades: []
  };
}

export function labelForPublishMode(mode: PublishMode, confidence: number): ConfidenceLabel {
  if (mode === "final" && confidence >= 0.82) {
    return "alta";
  }
  if (mode === "rejected" || confidence < 0.55) {
    return "baixa";
  }
  return "media";
}

export function computeMergeConfidence(diagnostics: JobDiagnostics): number {
  const metrics = diagnostics.colmap;
  const chunkCoverage =
    diagnostics.chunkStats?.coveredImageRatio ??
    diagnostics.chunkStats?.salvageableImageRatio ??
    diagnostics.chunkStats?.validRatio ??
    metrics.registeredRatio;
  const chunkScore = Math.max(diagnostics.chunkStats?.validRatio ?? 0, chunkCoverage);
  const registeredScore = metrics.registeredRatio;
  const pointScore = Math.min(1, metrics.pointCount / interiorPolicyThresholds.colmapFinal.minPointCount);
  const observationScore = Math.min(
    1,
    (metrics.meanObservationsPerRegImage ?? 0) / interiorPolicyThresholds.colmapFinal.minMeanObservations
  );
  const reprojectionScore = Math.max(
    0,
    1 - Math.max(0, (metrics.meanReprojectionError ?? 9) - 0.8) / 1.2
  );

  return Math.round(
    Math.min(1, Math.max(0, registeredScore * 0.34 + chunkScore * 0.2 + pointScore * 0.18 + observationScore * 0.18 + reprojectionScore * 0.1)) *
      100
  ) / 100;
}

export function decideInteriorColmapPublishMode(diagnostics: JobDiagnostics): {
  accepted: boolean;
  publishMode: PublishMode;
  confidenceLabel: ConfidenceLabel;
  category: string | null;
  reason: string | null;
} {
  const metrics = diagnostics.colmap;
  const thresholds = interiorPolicyThresholds;
  const mergeConfidence = computeMergeConfidence(diagnostics);
  const chunkRatio = diagnostics.chunkStats?.validRatio ?? 1;
  const chunkCoverage =
    diagnostics.chunkStats?.coveredImageRatio ??
    diagnostics.chunkStats?.salvageableImageRatio ??
    chunkRatio;
  const salvageableCoverage = diagnostics.chunkStats?.salvageableImageRatio ?? chunkCoverage;

  const strongGlobalPass =
    metrics.registeredRatio >= thresholds.colmapFinal.minRegisteredRatio &&
    (metrics.meanReprojectionError ?? Number.POSITIVE_INFINITY) <= thresholds.colmapFinal.maxReprojectionError &&
    metrics.pointCount >= thresholds.colmapFinal.minPointCount &&
    (metrics.meanTrackLength ?? 0) >= thresholds.colmapFinal.minTrackLength &&
    (metrics.meanObservationsPerRegImage ?? 0) >= thresholds.colmapFinal.minMeanObservations;

  const finalPass =
    strongGlobalPass &&
    (chunkCoverage >= thresholds.chunk.minValidChunkRatio || chunkRatio >= thresholds.chunk.minValidChunkRatio || mergeConfidence >= 0.82);

  if (finalPass) {
    return {
      accepted: true,
      publishMode: "final",
      confidenceLabel: labelForPublishMode("final", mergeConfidence),
      category: null,
      reason: null
    };
  }

  const bestEffortPass =
    metrics.registeredRatio >= thresholds.bestEffort.minRegisteredRatio &&
    (metrics.meanReprojectionError ?? Number.POSITIVE_INFINITY) <= thresholds.bestEffort.maxReprojectionError &&
    metrics.pointCount >= thresholds.bestEffort.minPointCount &&
    (metrics.meanObservationsPerRegImage ?? 0) >= thresholds.bestEffort.minMeanObservations &&
    (chunkCoverage >= 0.45 || salvageableCoverage >= 0.55 || chunkRatio >= 0.5 || mergeConfidence >= 0.72 || strongGlobalPass);

  if (bestEffortPass) {
    return {
      accepted: true,
      publishMode: "best-effort",
      confidenceLabel: labelForPublishMode("best-effort", mergeConfidence),
      category: null,
      reason: strongGlobalPass
        ? "A geometria global ficou forte, mas a continuidade por chunks ficou baixa; o app publicara a maior componente limpa como best-effort."
        : "A geometria global ficou util, mas abaixo do limiar final; o app publicara a maior componente limpa como best-effort."
    };
  }

  const reasons = [
    `registro ${Math.round(metrics.registeredRatio * 100)}%`,
    `pontos ${metrics.pointCount}`,
    `obs/imagem ${Math.round(metrics.meanObservationsPerRegImage ?? 0)}`,
    `chunks validos ${Math.round(chunkRatio * 100)}%`,
    `cobertura chunk ${Math.round(chunkCoverage * 100)}%`
  ];

  return {
    accepted: false,
    publishMode: "rejected",
    confidenceLabel: "baixa",
    category: "geometry-gate",
    reason: `A captura nao sustentou nem uma publicacao best-effort confiavel (${reasons.join(", ")}).`
  };
}

export function decideReferenceFramePublishMode(
  sceneType: SceneType,
  currentMode: PublishMode,
  referenceFrame: ReferenceFrame | null
): {
  accepted: boolean;
  publishMode: PublishMode;
  confidenceLabel: ConfidenceLabel;
  category: string | null;
  reason: string | null;
} {
  if (sceneType !== "interior") {
    return {
      accepted: true,
      publishMode: currentMode,
      confidenceLabel: labelForPublishMode(currentMode, 1),
      category: null,
      reason: null
    };
  }

  const confidence = referenceFrame?.confidence ?? 0;
  if (confidence >= interiorPolicyThresholds.referenceFrame.finalConfidence && currentMode === "final") {
    return {
      accepted: true,
      publishMode: "final",
      confidenceLabel: labelForPublishMode("final", confidence),
      category: null,
      reason: null
    };
  }

  if (confidence >= interiorPolicyThresholds.referenceFrame.bestEffortConfidence) {
    return {
      accepted: true,
      publishMode: "best-effort",
      confidenceLabel: labelForPublishMode("best-effort", confidence),
      category: null,
      reason: null
    };
  }

  return {
    accepted: false,
    publishMode: "rejected",
    confidenceLabel: "baixa",
    category: "reference-frame",
    reason: "O piso e o teto nao ficaram confiaveis o bastante nem para publicar um best-effort limpo."
  };
}
