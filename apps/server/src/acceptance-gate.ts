import type { JobDiagnostics, ReferenceFrame, SceneType } from "./types.js";
import { interiorPolicyThresholds } from "./pipeline-policy.js";

export interface GateDecision {
  accepted: boolean;
  category: string | null;
  reason: string | null;
}

interface ColmapGateThresholds {
  minRegisteredRatio: number;
  maxReprojectionError: number;
  minPointCount: number;
  minTrackLength: number;
  minMeanObservations: number;
}

const colmapThresholds: Record<SceneType, ColmapGateThresholds> = {
  object: {
    minRegisteredRatio: 0.75,
    maxReprojectionError: 1.6,
    minPointCount: 2000,
    minTrackLength: 3,
    minMeanObservations: 80
  },
  interior: {
    minRegisteredRatio: interiorPolicyThresholds.colmapFinal.minRegisteredRatio,
    maxReprojectionError: interiorPolicyThresholds.colmapFinal.maxReprojectionError,
    minPointCount: interiorPolicyThresholds.colmapFinal.minPointCount,
    minTrackLength: interiorPolicyThresholds.colmapFinal.minTrackLength,
    minMeanObservations: interiorPolicyThresholds.colmapFinal.minMeanObservations
  },
  exterior: {
    minRegisteredRatio: 0.88,
    maxReprojectionError: 1.6,
    minPointCount: 15000,
    minTrackLength: 2.8,
    minMeanObservations: 700
  }
};

function ratio(count: number, total: number): number {
  return total > 0 ? count / total : 0;
}

export function evaluatePhotoAcceptance(diagnostics: JobDiagnostics): GateDecision {
  const summary = diagnostics.summary;
  const blurryRatio = ratio(summary.blurryImages, Math.max(summary.analyzedImages, 1));
  const darkRatio = ratio(summary.darkImages, Math.max(summary.analyzedImages, 1));
  const duplicateRatio = ratio(summary.duplicateImages, Math.max(summary.analyzedImages, 1));

  if (summary.coverageScore < interiorPolicyThresholds.photo.minCoverage) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: `Cobertura insuficiente para reconstrucao definitiva (${summary.coverageScore}/100).`
    };
  }

  if (summary.overlapScore < interiorPolicyThresholds.photo.minOverlap) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: `Sobreposicao util insuficiente entre as fotos (${summary.overlapScore}/100).`
    };
  }

  if (summary.sequenceScore < interiorPolicyThresholds.photo.minSequence) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: `A sequencia de captura ainda esta fraca para uma referencia espacial confiavel (${summary.sequenceScore}/100).`
    };
  }

  if (summary.neutralFrameScore < 45) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: `A sequencia ficou com poucos quadros neutros para sustentar a geometria principal (${summary.neutralFrameScore}/100).`
    };
  }

  if (summary.anchorContinuityScore < 60) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: `Os marcos visuais fortes nao se repetem com frequencia suficiente ao longo da captura (${summary.anchorContinuityScore}/100).`
    };
  }

  if (blurryRatio > interiorPolicyThresholds.photo.maxBadFrameRatio) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: "Ha fotos demais com baixa nitidez para uma reconstruicao final confiavel."
    };
  }

  if (darkRatio > interiorPolicyThresholds.photo.maxBadFrameRatio) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: "Ha fotos demais com iluminacao insuficiente para uma reconstruicao final confiavel."
    };
  }

  if (duplicateRatio > interiorPolicyThresholds.photo.maxBadFrameRatio) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: "Ha fotos demais quase duplicadas, reduzindo a paralaxe util do conjunto."
    };
  }

  if (summary.occlusionPenalty > 70) {
    return {
      accepted: false,
      category: "photo-gate",
      reason: "Muitos quadros ficaram ocluidos por coluna ou parede muito proxima nas bordas."
    };
  }

  return {
    accepted: true,
    category: null,
    reason: null
  };
}

export function evaluateColmapAcceptance(sceneType: SceneType, diagnostics: JobDiagnostics): GateDecision {
  const thresholds = colmapThresholds[sceneType];
  const metrics = diagnostics.colmap;

  if (!metrics.available) {
    return {
      accepted: false,
      category: "dependency",
      reason: metrics.reason ?? "O backend geometrico baseado em COLMAP nao esta disponivel nesta maquina."
    };
  }

  if (metrics.registeredRatio < thresholds.minRegisteredRatio) {
    return {
      accepted: false,
      category: "geometry-gate",
      reason: `O registro das cameras ficou abaixo do minimo para ${sceneType} (${Math.round(metrics.registeredRatio * 100)}%).`
    };
  }

  if ((metrics.meanReprojectionError ?? Number.POSITIVE_INFINITY) > thresholds.maxReprojectionError) {
    return {
      accepted: false,
      category: "geometry-gate",
      reason: `O erro reprojetado do mapa ficou alto demais (${metrics.meanReprojectionError?.toFixed(2)} px).`
    };
  }

  if (metrics.pointCount < thresholds.minPointCount) {
    return {
      accepted: false,
      category: "geometry-gate",
      reason: `O mapa esparso ficou fraco demais (${metrics.pointCount} pontos 3D).`
    };
  }

  if ((metrics.meanTrackLength ?? 0) < thresholds.minTrackLength) {
    return {
      accepted: false,
      category: "geometry-gate",
      reason: `As trilhas geometricas ficaram curtas demais (${metrics.meanTrackLength?.toFixed(2)} observacoes por ponto).`
    };
  }

  if ((metrics.meanObservationsPerRegImage ?? 0) < thresholds.minMeanObservations) {
    return {
      accepted: false,
      category: "geometry-gate",
      reason: `O mapa esparso nao sustentou observacoes suficientes por imagem (${Math.round(metrics.meanObservationsPerRegImage ?? 0)}).`
    };
  }

  return {
    accepted: true,
    category: null,
    reason: null
  };
}

export function evaluateReferenceFrameAcceptance(
  sceneType: SceneType,
  referenceFrame: ReferenceFrame | null
): GateDecision {
  if (sceneType !== "interior") {
    return {
      accepted: true,
      category: null,
      reason: null
    };
  }

  if (!referenceFrame || referenceFrame.confidence < interiorPolicyThresholds.referenceFrame.finalConfidence) {
    return {
      accepted: false,
      category: "reference-frame",
      reason: "O piso e o teto nao ficaram confiaveis o bastante para publicar uma reconstruicao final."
    };
  }

  return {
    accepted: true,
    category: null,
    reason: null
  };
}
