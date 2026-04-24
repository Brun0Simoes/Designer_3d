import sharp from "sharp";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  DiagnosticIssue,
  FlaggedPhoto,
  HardwareDowngrade,
  JobDiagnostics,
  PipelinePolicySnapshot,
  PipelineProfile,
  ProcessedFrame,
  PublishMode,
  ResourceBudget,
  SceneType,
  UploadImage
} from "./types.js";
import { createPolicySnapshot, INTERIOR_POLICY_VERSION } from "./pipeline-policy.js";

const RECOMMENDED_MINIMUM_IMAGES: Record<SceneType, number> = {
  object: 30,
  interior: 60,
  exterior: 80
};

interface PhotoMetrics {
  fileName: string;
  originalName: string;
  width: number;
  height: number;
  megapixels: number;
  brightness: number;
  contrast: number;
  sharpness: number;
  hash: string;
  reasons: string[];
  duplicateOf: string | null;
  normalized: boolean;
  floorCoverage: number;
  ceilingCoverage: number;
  reflectionScore: number;
  occlusionScore: number;
  detailCentroidY: number;
  classification: ProcessedFrame["classification"];
  decision: ProcessedFrame["decision"];
  isAnchor: boolean;
}

function average(values: number[]): number {
  if (!values.length) {
    return 0;
  }

  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function standardDeviation(values: number[]): number {
  if (values.length <= 1) {
    return 0;
  }

  const mean = average(values);
  const variance = average(values.map((value) => (value - mean) ** 2));
  return Math.sqrt(variance);
}

function round(value: number, precision = 2): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function computeLaplacianVariance(pixels: Uint8Array, width: number, height: number): number {
  if (width < 3 || height < 3) {
    return 0;
  }

  const responses: number[] = [];
  const kernel = [
    [0, 1, 0],
    [1, -4, 1],
    [0, 1, 0]
  ] as const;

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      let value = 0;
      for (let ky = -1; ky <= 1; ky += 1) {
        for (let kx = -1; kx <= 1; kx += 1) {
          const sourceIndex = (y + ky) * width + (x + kx);
          value += pixels[sourceIndex]! * kernel[ky + 1]![kx + 1]!;
        }
      }
      responses.push(value);
    }
  }

  return standardDeviation(responses);
}

function computeDifferenceHash(pixels: Uint8Array, width: number, height: number): string {
  if (width < 2 || height < 1) {
    return "";
  }

  const bits: string[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width - 1; x += 1) {
      const left = pixels[y * width + x] ?? 0;
      const right = pixels[y * width + x + 1] ?? 0;
      bits.push(left > right ? "1" : "0");
    }
  }

  return bits.join("");
}

function hammingDistance(left: string, right: string): number {
  const size = Math.min(left.length, right.length);
  let distance = Math.abs(left.length - right.length);
  for (let index = 0; index < size; index += 1) {
    if (left[index] !== right[index]) {
      distance += 1;
    }
  }
  return distance;
}

function computeGradientMap(pixels: Uint8Array, width: number, height: number): Float32Array {
  const gradients = new Float32Array(width * height);
  if (width < 3 || height < 3) {
    return gradients;
  }

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x;
      const dx = Math.abs((pixels[index + 1] ?? 0) - (pixels[index - 1] ?? 0));
      const dy = Math.abs((pixels[index + width] ?? 0) - (pixels[index - width] ?? 0));
      gradients[index] = dx + dy;
    }
  }

  return gradients;
}

function computeBandMetrics(
  pixels: Uint8Array,
  gradients: Float32Array,
  width: number,
  height: number,
  fromYRatio: number,
  toYRatio: number
): {
  detailWeight: number;
  brightness: number;
  contrast: number;
  highlightRatio: number;
  lowGradientBrightRatio: number;
} {
  const fromY = Math.max(0, Math.floor(height * fromYRatio));
  const toY = Math.min(height, Math.ceil(height * toYRatio));
  const brightnessValues: number[] = [];
  const gradientValues: number[] = [];
  let highlights = 0;
  let smoothBright = 0;
  let samples = 0;

  for (let y = fromY; y < toY; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const brightness = (pixels[index] ?? 0) / 255;
      const gradient = gradients[index] ?? 0;
      brightnessValues.push(brightness);
      gradientValues.push(gradient);
      if (brightness >= 0.72) {
        highlights += 1;
      }
      if (brightness >= 0.62 && gradient <= 24) {
        smoothBright += 1;
      }
      samples += 1;
    }
  }

  return {
    detailWeight: gradientValues.reduce((sum, value) => sum + value, 0),
    brightness: average(brightnessValues),
    contrast: standardDeviation(brightnessValues),
    highlightRatio: samples > 0 ? highlights / samples : 0,
    lowGradientBrightRatio: samples > 0 ? smoothBright / samples : 0
  };
}

function computeSideOcclusionScore(
  pixels: Uint8Array,
  gradients: Float32Array,
  width: number,
  height: number
): number {
  const stripWidth = Math.max(4, Math.round(width * 0.16));

  const sideScore = (startX: number, endX: number): number => {
    let lowTextureBright = 0;
    let solidTone = 0;
    let samples = 0;

    for (let y = 0; y < height; y += 1) {
      for (let x = startX; x < endX; x += 1) {
        const index = y * width + x;
        const brightness = (pixels[index] ?? 0) / 255;
        const gradient = gradients[index] ?? 0;
        if (brightness >= 0.62 && gradient <= 18) {
          lowTextureBright += 1;
        }
        if (gradient <= 10) {
          solidTone += 1;
        }
        samples += 1;
      }
    }

    if (samples === 0) {
      return 0;
    }

    const brightRatio = lowTextureBright / samples;
    const solidRatio = solidTone / samples;
    return clamp((brightRatio * 0.65 + solidRatio * 0.35) * 100, 0, 100);
  };

  return round(Math.max(sideScore(0, stripWidth), sideScore(width - stripWidth, width)), 1);
}

function deriveBandCoverage(detailWeight: number): number {
  const normalized = clamp((detailWeight - 0.33) / 0.67, 0, 1);
  return round(normalized * 100, 1);
}

function classifyFrame(metrics: PhotoMetrics): ProcessedFrame["classification"] {
  if (metrics.occlusionScore >= 58) {
    return "auxiliary";
  }

  if (metrics.ceilingCoverage >= 38 && metrics.detailCentroidY <= 0.47) {
    return "upward";
  }

  if (metrics.floorCoverage >= 38 && metrics.detailCentroidY >= 0.53) {
    return "downward";
  }

  return "neutral";
}

function initialDecision(metrics: PhotoMetrics): ProcessedFrame["decision"] {
  if (
    metrics.sharpness < 14 ||
    metrics.floorCoverage > 60 ||
    metrics.ceilingCoverage > 60 ||
    metrics.occlusionScore > 74
  ) {
    return "discarded";
  }

  if (metrics.classification === "auxiliary" || metrics.reflectionScore > 88) {
    return "auxiliary";
  }

  return "kept";
}

function scoreFrameForSelection(metrics: PhotoMetrics): number {
  return (
    metrics.sharpness * 1.2 +
    metrics.contrast * 180 -
    metrics.reflectionScore * 0.7 -
    metrics.occlusionScore * 0.9 -
    (metrics.duplicateOf ? 24 : 0)
  );
}

function selectBalancedFrameDecisions(metrics: PhotoMetrics[]): void {
  const usable = metrics.filter((metric) => metric.decision !== "discarded");
  if (!usable.length) {
    return;
  }

  const targetSupportFrames = Math.max(3, Math.round(usable.length * 0.15));
  const byClass = {
    upward: usable.filter((metric) => metric.classification === "upward"),
    downward: usable.filter((metric) => metric.classification === "downward")
  };

  for (const key of ["upward", "downward"] as const) {
    const items = byClass[key].sort((left, right) => scoreFrameForSelection(right) - scoreFrameForSelection(left));
    items.forEach((metric, index) => {
      if (index < targetSupportFrames) {
        metric.decision = "kept";
      } else if (metric.decision !== "discarded") {
        metric.decision = "auxiliary";
      }
    });
  }
}

function markAnchorFrames(metrics: PhotoMetrics[]): void {
  const windowSize = 5;
  const eligible = metrics.filter((metric) => metric.decision !== "discarded" && metric.classification === "neutral");
  let lastAnchorIndex = -100;

  for (let index = 0; index < metrics.length; index += 1) {
    const metric = metrics[index]!;
    if (!eligible.includes(metric)) {
      continue;
    }

    const previousHash = index > 0 ? metrics[index - 1]!.hash : "";
    const nextHash = index < metrics.length - 1 ? metrics[index + 1]!.hash : "";
    const novelty = Math.max(hammingDistance(metric.hash, previousHash), hammingDistance(metric.hash, nextHash));
    const anchorScore = metric.sharpness + metric.contrast * 180 + novelty;
    if (anchorScore >= 52 && index - lastAnchorIndex >= 2) {
      metric.isAnchor = true;
      metric.decision = "kept";
      lastAnchorIndex = index;
    }
  }

  for (let start = 0; start < metrics.length; start += 1) {
    const window = metrics.slice(start, start + windowSize);
    if (!window.length || window.some((metric) => metric.isAnchor)) {
      continue;
    }

    const fallback = window
      .filter((metric) => metric.decision !== "discarded")
      .sort((left, right) => scoreFrameForSelection(right) - scoreFrameForSelection(left))[0];
    if (fallback) {
      fallback.isAnchor = true;
      fallback.decision = "kept";
    }
  }
}

function computeAnchorContinuityScore(metrics: PhotoMetrics[]): number {
  if (!metrics.length) {
    return 0;
  }

  const windowSize = 5;
  let coveredWindows = 0;
  let totalWindows = 0;
  for (let start = 0; start < metrics.length; start += 1) {
    const window = metrics.slice(start, start + windowSize);
    if (!window.length) {
      continue;
    }
    totalWindows += 1;
    if (window.some((metric) => metric.isAnchor)) {
      coveredWindows += 1;
    }
  }

  return clamp(Math.round((coveredWindows / Math.max(totalWindows, 1)) * 100), 0, 100);
}

function createProcessedFrame(metric: PhotoMetrics): ProcessedFrame {
  return {
    fileName: metric.fileName,
    originalName: metric.originalName,
    width: metric.width,
    height: metric.height,
    megapixels: round(metric.megapixels, 2),
    brightness: round(metric.brightness, 3),
    contrast: round(metric.contrast, 3),
    sharpness: round(metric.sharpness, 2),
    classification: metric.classification,
    decision: metric.decision,
    isAnchor: metric.isAnchor,
    floorCoverage: round(metric.floorCoverage, 1),
    ceilingCoverage: round(metric.ceilingCoverage, 1),
    reflectionScore: round(metric.reflectionScore, 1),
    occlusionScore: round(metric.occlusionScore, 1),
    reasons: metric.reasons
  };
}

function ratioToScore(actualRatio: number, targetRatio: number, tolerance = 0.12): number {
  const distance = Math.abs(actualRatio - targetRatio);
  if (distance <= tolerance) {
    return 100;
  }
  return clamp(Math.round(100 - ((distance - tolerance) / Math.max(0.01, 1 - tolerance)) * 100), 0, 100);
}

function createIssue(
  id: string,
  severity: DiagnosticIssue["severity"],
  code: string,
  message: string,
  suggestion: string | null,
  fileName: string | null = null
): DiagnosticIssue {
  return {
    id,
    severity,
    code,
    message,
    fileName,
    suggestion
  };
}

async function analyzePhoto(filePath: string, image: UploadImage): Promise<PhotoMetrics> {
  const metadata = await sharp(filePath).rotate().metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  const megapixels = width > 0 && height > 0 ? (width * height) / 1_000_000 : 0;

  const normalized = sharp(filePath).rotate().grayscale();
  const grayscale = await normalized
    .clone()
    .resize(64, 64, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const grayscalePixels = grayscale.data;
  const normalizedValues = Array.from(grayscalePixels, (value) => value / 255);
  const brightness = average(normalizedValues);
  const contrast = standardDeviation(normalizedValues);
  const sharpness = computeLaplacianVariance(grayscalePixels, grayscale.info.width, grayscale.info.height);
  const gradients = computeGradientMap(grayscalePixels, grayscale.info.width, grayscale.info.height);
  const topBand = computeBandMetrics(grayscalePixels, gradients, grayscale.info.width, grayscale.info.height, 0, 1 / 3);
  const middleBand = computeBandMetrics(grayscalePixels, gradients, grayscale.info.width, grayscale.info.height, 1 / 3, 2 / 3);
  const bottomBand = computeBandMetrics(grayscalePixels, gradients, grayscale.info.width, grayscale.info.height, 2 / 3, 1);
  const totalDetailWeight = topBand.detailWeight + middleBand.detailWeight + bottomBand.detailWeight || 1;
  let detailCentroidWeight = 0;
  let detailWeightSum = 0;
  for (let y = 0; y < grayscale.info.height; y += 1) {
    for (let x = 0; x < grayscale.info.width; x += 1) {
      const index = y * grayscale.info.width + x;
      const weight = gradients[index] ?? 0;
      detailCentroidWeight += y * weight;
      detailWeightSum += weight;
    }
  }
  const detailCentroidY = detailWeightSum > 0 ? detailCentroidWeight / detailWeightSum / Math.max(1, grayscale.info.height - 1) : 0.5;
  const floorCoverage = deriveBandCoverage(bottomBand.detailWeight / totalDetailWeight);
  const ceilingCoverage = deriveBandCoverage(topBand.detailWeight / totalDetailWeight);
  const reflectionScore = round(
    clamp(
      (bottomBand.highlightRatio - 0.18) * 140 +
        (bottomBand.lowGradientBrightRatio - 0.2) * 120 -
        middleBand.contrast * 120,
      0,
      100
    ),
    1
  );
  const occlusionScore = computeSideOcclusionScore(grayscalePixels, gradients, grayscale.info.width, grayscale.info.height);

  const hashSample = await normalized
    .clone()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const hash = computeDifferenceHash(hashSample.data, hashSample.info.width, hashSample.info.height);

  const reasons: string[] = [];

  if (megapixels < 1.2 || Math.min(width, height) < 900) {
    reasons.push("resolucao-baixa");
  }

  if (brightness < 0.18) {
    reasons.push("escura");
  }

  if (contrast < 0.08) {
    reasons.push("baixo-contraste");
  }

  if (sharpness < 18) {
    reasons.push("pouca-nitidez");
  }

  const provisional: PhotoMetrics = {
    fileName: image.storedName,
    originalName: image.originalName,
    width,
    height,
    megapixels,
    brightness,
    contrast,
    sharpness,
    hash,
    reasons,
    duplicateOf: null,
    normalized: false,
    floorCoverage,
    ceilingCoverage,
    reflectionScore,
    occlusionScore,
    detailCentroidY,
    classification: "neutral",
    decision: "kept",
    isAnchor: false
  };

  provisional.classification = classifyFrame(provisional);
  provisional.decision = initialDecision(provisional);

  if (provisional.classification === "upward") {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "enquadramento-alto"]));
  }
  if (provisional.classification === "downward") {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "enquadramento-baixo"]));
  }
  if (provisional.classification === "auxiliary") {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "quadro-auxiliar"]));
  }
  if (provisional.reflectionScore >= 42) {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "reflexo-dominante"]));
  }
  if (provisional.occlusionScore >= 58) {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "oclusao-lateral"]));
  }
  if (provisional.floorCoverage > 60) {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "chao-dominante"]));
  }
  if (provisional.ceilingCoverage > 60) {
    provisional.reasons = Array.from(new Set([...provisional.reasons, "teto-dominante"]));
  }

  return provisional;
}

async function normalizePhotoFile(filePath: string): Promise<boolean> {
  const extension = filePath.split(".").pop()?.toLowerCase() ?? "jpg";
  const source = await readFile(filePath);
  const metadata = await sharp(source).metadata();
  const requiresRotation = metadata.orientation !== undefined && metadata.orientation !== 1;
  if (!requiresRotation && ["jpg", "jpeg", "png"].includes(extension)) {
    return false;
  }

  const image = sharp(source).rotate();
  let buffer: Buffer;
  if (extension === "png") {
    buffer = await image.png({ compressionLevel: 9 }).toBuffer();
  } else {
    buffer = await image.jpeg({ quality: 96, mozjpeg: true }).toBuffer();
  }
  await writeFile(filePath, buffer);
  return true;
}

function markDuplicates(metrics: PhotoMetrics[]): void {
  for (let index = 0; index < metrics.length; index += 1) {
    const current = metrics[index]!;
    if (current.duplicateOf) {
      continue;
    }

    for (let compareIndex = index + 1; compareIndex < metrics.length; compareIndex += 1) {
      const candidate = metrics[compareIndex]!;
      if (candidate.duplicateOf) {
        continue;
      }

      const sameShape =
        Math.abs(current.width - candidate.width) < 24 && Math.abs(current.height - candidate.height) < 24;
      if (!sameShape) {
        continue;
      }

      const distance = hammingDistance(current.hash, candidate.hash);
      if (distance <= 4) {
        candidate.duplicateOf = current.fileName;
        candidate.reasons = Array.from(new Set([...candidate.reasons, "duplicada"]));
      }
    }
  }
}

function toFlaggedPhoto(metric: PhotoMetrics): FlaggedPhoto {
  return {
    fileName: metric.fileName,
    originalName: metric.originalName,
    width: metric.width,
    height: metric.height,
    megapixels: round(metric.megapixels, 2),
    brightness: round(metric.brightness, 3),
    contrast: round(metric.contrast, 3),
    sharpness: round(metric.sharpness, 2),
    duplicateOf: metric.duplicateOf,
    reasons: metric.reasons
  };
}

function buildSequentialDistances(metrics: PhotoMetrics[]): number[] {
  const distances: number[] = [];
  for (let index = 1; index < metrics.length; index += 1) {
    distances.push(hammingDistance(metrics[index - 1]!.hash, metrics[index]!.hash));
  }
  return distances;
}

function estimateCoverageScore(sceneType: SceneType, totalImages: number, distances: number[]): number {
  const minimum = RECOMMENDED_MINIMUM_IMAGES[sceneType];
  const imageCoverage = clamp((totalImages / minimum) * 70, 0, 70);
  if (!distances.length) {
    return Math.round(imageCoverage);
  }

  const meaningfulTransitions = distances.filter((distance) => distance >= 8 && distance <= 42).length;
  const transitionCoverage = clamp((meaningfulTransitions / distances.length) * 30, 0, 30);
  return Math.round(imageCoverage + transitionCoverage);
}

function estimateOverlapScore(distances: number[]): number {
  if (!distances.length) {
    return 0;
  }

  const penalties = distances.reduce((sum, distance) => {
    if (distance < 4) {
      return sum + 14;
    }
    if (distance > 48) {
      return sum + 10;
    }
    if (distance < 8 || distance > 38) {
      return sum + 4;
    }
    return sum;
  }, 0);

  return clamp(Math.round(100 - penalties / distances.length), 0, 100);
}

function estimateSequenceScore(metrics: PhotoMetrics[], distances: number[]): number {
  if (metrics.length <= 2) {
    return 100;
  }

  const duplicates = metrics.filter((metric) => metric.duplicateOf).length;
  const erraticJumps = distances.filter((distance) => distance > 48).length;
  return clamp(Math.round(100 - duplicates * 6 - erraticJumps * 4), 0, 100);
}

function buildRecommendations(sceneType: SceneType, metrics: PhotoMetrics[]): string[] {
  const recommendations = new Set<string>();
  const total = metrics.length || 1;
  const duplicates = metrics.filter((metric) => metric.duplicateOf).length;
  const blurry = metrics.filter((metric) => metric.reasons.includes("pouca-nitidez")).length;
  const dark = metrics.filter((metric) => metric.reasons.includes("escura")).length;
  const discarded = metrics.filter((metric) => metric.decision === "discarded").length;
  const auxiliary = metrics.filter((metric) => metric.decision === "auxiliary").length;
  const neutral = metrics.filter((metric) => metric.classification === "neutral" && metric.decision !== "discarded").length;
  const upward = metrics.filter((metric) => metric.classification === "upward" && metric.decision !== "discarded").length;
  const downward = metrics.filter((metric) => metric.classification === "downward" && metric.decision !== "discarded").length;
  const anchors = metrics.filter((metric) => metric.isAnchor).length;

  if (metrics.length < RECOMMENDED_MINIMUM_IMAGES[sceneType]) {
    recommendations.add(`Capture mais fotos para ${sceneType}; o ideal para este modo comeca em ${RECOMMENDED_MINIMUM_IMAGES[sceneType]} imagens.`);
  }

  if (duplicates / total >= 0.12) {
    recommendations.add("Evite disparos quase identicos; caminhe um pouco entre as fotos para aumentar a paralaxe.");
  }

  if (blurry / total >= 0.15) {
    recommendations.add("Refaca as fotos com movimento mais lento e melhor estabilizacao para aumentar a nitidez.");
  }

  if (dark / total >= 0.15) {
    recommendations.add("Aumente a iluminacao ambiente e mantenha a exposicao mais constante entre as fotos.");
  }

  if (discarded > 0) {
    recommendations.add("Evite quadros extremos apontando demais para o chao, para o teto ou com a borda ocluida por coluna muito proxima.");
  }

  if (auxiliary / total >= 0.18) {
    recommendations.add("Mantenha mais quadros neutros; use vistas altas e baixas apenas como apoio e nao como maioria da captura.");
  }

  if (anchors < Math.max(4, Math.round(metrics.length / 6))) {
    recommendations.add("Revisite marcos visuais fortes com mais frequencia: sofás, painel, portas, jardim interno e eixo central do ambiente.");
  }

  if (sceneType === "interior" && neutral < Math.max(10, Math.round(metrics.length * 0.55))) {
    recommendations.add("Para interiores amplos, mantenha a maior parte das fotos em enquadramento neutro, com piso, mobiliario e topo do ambiente no mesmo quadro.");
  }

  if (sceneType === "interior" && (upward === 0 || downward === 0)) {
    recommendations.add("Inclua algumas vistas altas e algumas vistas baixas para amarrar teto, piso e encontros com as paredes.");
  }

  if (sceneType === "interior") {
    recommendations.add("Inclua voltas completas pelos cantos e pelas paredes para melhorar a profundidade do ambiente.");
  }

  if (sceneType === "object") {
    recommendations.add("Circule o objeto em 2 ou 3 alturas diferentes para cobrir topo, laterais e base visivel.");
  }

  if (sceneType === "exterior") {
    recommendations.add("Reduza enquadramentos com muito ceu e mantenha distancia parecida entre as fachadas.");
  }

  return Array.from(recommendations);
}

function createDefaultDiagnostics(sceneType: SceneType, imageCount: number): JobDiagnostics {
  return {
    sceneType,
    qualityScore: 0,
    reportUrl: null,
    attemptedProfiles: [],
    activeProfile: null,
    recommendedMinimumImages: RECOMMENDED_MINIMUM_IMAGES[sceneType],
    summary: {
      totalImages: imageCount,
      analyzedImages: imageCount,
      averageMegapixels: 0,
      blurryImages: 0,
      darkImages: 0,
      lowContrastImages: 0,
      lowResolutionImages: 0,
      duplicateImages: 0,
      normalizedImages: 0,
      coverageScore: 0,
      overlapScore: 0,
      sequenceScore: 0,
      keptImages: 0,
      auxiliaryImages: 0,
      discardedImages: 0,
      neutralFrameScore: 0,
      upwardFrameScore: 0,
      downwardFrameScore: 0,
      anchorContinuityScore: 0,
      reflectionPenalty: 0,
      occlusionPenalty: 0
    },
    issues: [],
    recommendations: [],
    flaggedPhotos: [],
    frames: [],
    framesUsedInSparse: [],
    framesUsedInDense: [],
    resourceBudget: null,
    policyVersion: INTERIOR_POLICY_VERSION,
    policySnapshot: null,
    chunkStats: null,
    mergeConfidence: 0,
    publishMode: "rejected",
    confidenceLabel: "baixa",
    hardwareDowngrades: [],
    textureStats: null,
    atlasStats: null,
    interiorFaceCoverage: 0,
    exteriorNeutralizedFaces: 0,
    seamScore: 0,
    holeStats: null,
    renderability: {
      faithfulNonEmpty: false,
      selectedNonEmpty: false,
      checkedAt: null,
      reason: null
    },
    baselineComparison: null,
    colmapMatchStrategy: null,
    anchorLoopStats: null,
    candidateDecisionReason: null,
    failureCategory: null,
    failureReason: null,
    colmap: {
      backend: null,
      available: false,
      inputImages: imageCount,
      registeredImages: 0,
      registeredRatio: 0,
      pointCount: 0,
      meanReprojectionError: null,
      meanTrackLength: null,
      meanObservationsPerRegImage: null,
      sparsePath: null,
      reason: null
    },
    geometry: {
      referenceFrameConfidence: 0,
      removedComponents: 0,
      removedFaces: 0,
      interiorVolumeStats: null
    },
    fallbacks: {
      pipeline: null,
      faithful: null
    }
  };
}

export function normalizeJobDiagnostics(
  diagnostics: JobDiagnostics | null | undefined,
  sceneType: SceneType,
  imageCount: number
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  const fallback = createDefaultDiagnostics(sceneType, imageCount);
  return {
    ...fallback,
    ...diagnostics,
    reportUrl: diagnostics.reportUrl ?? fallback.reportUrl,
    summary: {
      ...fallback.summary,
      ...(diagnostics.summary ?? {})
    },
    issues: diagnostics.issues ?? fallback.issues,
    recommendations: diagnostics.recommendations ?? fallback.recommendations,
    flaggedPhotos: diagnostics.flaggedPhotos ?? fallback.flaggedPhotos,
    frames: diagnostics.frames ?? fallback.frames,
    framesUsedInSparse: diagnostics.framesUsedInSparse ?? fallback.framesUsedInSparse,
    framesUsedInDense: diagnostics.framesUsedInDense ?? fallback.framesUsedInDense,
    resourceBudget: diagnostics.resourceBudget ?? fallback.resourceBudget,
    policyVersion: diagnostics.policyVersion ?? fallback.policyVersion,
    policySnapshot: diagnostics.policySnapshot ?? fallback.policySnapshot,
    chunkStats: diagnostics.chunkStats ?? fallback.chunkStats,
    mergeConfidence: diagnostics.mergeConfidence ?? fallback.mergeConfidence,
    publishMode: diagnostics.publishMode ?? fallback.publishMode,
    confidenceLabel: diagnostics.confidenceLabel ?? fallback.confidenceLabel,
    hardwareDowngrades: diagnostics.hardwareDowngrades ?? fallback.hardwareDowngrades,
    textureStats: diagnostics.textureStats ?? fallback.textureStats,
    atlasStats: diagnostics.atlasStats ?? fallback.atlasStats,
    interiorFaceCoverage: diagnostics.interiorFaceCoverage ?? fallback.interiorFaceCoverage,
    exteriorNeutralizedFaces: diagnostics.exteriorNeutralizedFaces ?? fallback.exteriorNeutralizedFaces,
    seamScore: diagnostics.seamScore ?? fallback.seamScore,
    holeStats: diagnostics.holeStats ?? fallback.holeStats,
    renderability: {
      ...fallback.renderability,
      ...(diagnostics.renderability ?? {})
    },
    baselineComparison: diagnostics.baselineComparison ?? fallback.baselineComparison,
    colmapMatchStrategy: diagnostics.colmapMatchStrategy ?? fallback.colmapMatchStrategy,
    anchorLoopStats: diagnostics.anchorLoopStats ?? fallback.anchorLoopStats,
    candidateDecisionReason: diagnostics.candidateDecisionReason ?? fallback.candidateDecisionReason,
    colmap: {
      ...fallback.colmap,
      ...(diagnostics.colmap ?? {})
    },
    geometry: {
      ...fallback.geometry,
      ...(diagnostics.geometry ?? {})
    },
    fallbacks: {
      ...fallback.fallbacks,
      ...(diagnostics.fallbacks ?? {})
    }
  };
}

export async function analyzeInputPhotos(
  inputDir: string,
  uploadImages: UploadImage[],
  sceneType: SceneType
): Promise<JobDiagnostics> {
  const sortedImages = [...uploadImages].sort((left, right) => left.storedName.localeCompare(right.storedName));
  const metrics: PhotoMetrics[] = [];

  for (const image of sortedImages) {
    const filePath = join(inputDir, image.relativePath);
    const normalized = await normalizePhotoFile(filePath);
    const metric = await analyzePhoto(filePath, image);
    metric.normalized = normalized;
    metrics.push(metric);
  }

  markDuplicates(metrics);
  for (const metric of metrics) {
    if (metric.duplicateOf) {
      metric.decision = "auxiliary";
    }
  }

  // Scene-type-specific decision overrides (applied before balanced selection)
  for (const metric of metrics) {
    if (sceneType === "object") {
      // Object: occlusion around a centered subject is normal (background at edges).
      // Recover frames discarded only because of moderate occlusion.
      if (
        metric.decision === "discarded" &&
        metric.occlusionScore > 74 &&
        metric.occlusionScore <= 90 &&
        metric.sharpness >= 14 &&
        metric.floorCoverage <= 60 &&
        metric.ceilingCoverage <= 60
      ) {
        metric.decision = "kept";
        metric.reasons = metric.reasons.filter((r) => r !== "oclusao-lateral");
      }
    }

    if (sceneType === "exterior") {
      // Exterior: glass facades naturally produce high reflection scores.
      // Recover frames marked auxiliary only because of moderate reflection.
      if (
        metric.decision === "auxiliary" &&
        metric.reflectionScore > 88 &&
        metric.reflectionScore <= 95 &&
        metric.classification !== "auxiliary"
      ) {
        metric.decision = "kept";
        metric.reasons = metric.reasons.filter((r) => r !== "reflexo-dominante");
      }
    }
  }

  selectBalancedFrameDecisions(metrics);
  markAnchorFrames(metrics);

  const issues: DiagnosticIssue[] = [];
  const recommendedMinimumImages = RECOMMENDED_MINIMUM_IMAGES[sceneType];
  const averageMegapixels = average(metrics.map((metric) => metric.megapixels));
  const blurryImages = metrics.filter((metric) => metric.reasons.includes("pouca-nitidez")).length;
  const darkImages = metrics.filter((metric) => metric.reasons.includes("escura")).length;
  const lowContrastImages = metrics.filter((metric) => metric.reasons.includes("baixo-contraste")).length;
  const lowResolutionImages = metrics.filter((metric) => metric.reasons.includes("resolucao-baixa")).length;
  const duplicateImages = metrics.filter((metric) => metric.duplicateOf).length;
  const normalizedImages = metrics.filter((metric) => metric.normalized).length;
  const sequentialDistances = buildSequentialDistances(metrics);
  const coverageScore = estimateCoverageScore(sceneType, metrics.length, sequentialDistances);
  const overlapScore = estimateOverlapScore(sequentialDistances);
  const sequenceScore = estimateSequenceScore(metrics, sequentialDistances);
  const keptImages = metrics.filter((metric) => metric.decision === "kept").length;
  const auxiliaryImages = metrics.filter((metric) => metric.decision === "auxiliary").length;
  const discardedImages = metrics.filter((metric) => metric.decision === "discarded").length;
  const usableImages = metrics.filter((metric) => metric.decision !== "discarded");
  const neutralRatio = usableImages.length
    ? usableImages.filter((metric) => metric.classification === "neutral").length / usableImages.length
    : 0;
  const upwardRatio = usableImages.length
    ? usableImages.filter((metric) => metric.classification === "upward").length / usableImages.length
    : 0;
  const downwardRatio = usableImages.length
    ? usableImages.filter((metric) => metric.classification === "downward").length / usableImages.length
    : 0;
  const neutralFrameScore = ratioToScore(neutralRatio, 0.7, 0.18);
  const upwardFrameScore = ratioToScore(upwardRatio, 0.15, 0.12);
  const downwardFrameScore = ratioToScore(downwardRatio, 0.15, 0.12);
  const anchorContinuityScore = computeAnchorContinuityScore(metrics);
  const reflectionPenalty = Math.round(average(usableImages.map((metric) => metric.reflectionScore)));
  const occlusionPenalty = Math.round(average(usableImages.map((metric) => metric.occlusionScore)));

  if (metrics.length < recommendedMinimumImages) {
    issues.push(
      createIssue(
        "minimum-images",
        metrics.length < Math.max(8, Math.round(recommendedMinimumImages * 0.5)) ? "error" : "warning",
        "minimum-images",
        `O conjunto tem ${metrics.length} fotos; para ${sceneType} o ideal comeca em ${recommendedMinimumImages}.`,
        "Adicione mais cobertura antes de processar para melhorar a reconstrucao."
      )
    );
  }

  if (duplicateImages > 0) {
    issues.push(
      createIssue(
        "duplicate-images",
        duplicateImages >= Math.max(4, Math.round(metrics.length * 0.18)) ? "warning" : "info",
        "duplicate-images",
        `${duplicateImages} fotos parecem quase duplicadas.`,
        "Remova quadros muito parecidos para aumentar a variedade de pontos de vista."
      )
    );
  }

  if (blurryImages > 0) {
    issues.push(
      createIssue(
        "blurry-images",
        blurryImages >= Math.max(6, Math.round(metrics.length * 0.25)) ? "warning" : "info",
        "blurry-images",
        `${blurryImages} fotos apresentaram baixa nitidez.`,
        "Refaca fotos com movimento mais lento ou mais luz para reduzir tremido."
      )
    );
  }

  if (darkImages > 0) {
    issues.push(
      createIssue(
        "dark-images",
        darkImages >= Math.max(5, Math.round(metrics.length * 0.2)) ? "warning" : "info",
        "dark-images",
        `${darkImages} fotos estao escuras demais para uma profundidade confiavel.`,
        "Aumente a iluminacao ambiente ou refaca o conjunto em condicoes mais uniformes."
      )
    );
  }

  if (lowResolutionImages > 0) {
    issues.push(
      createIssue(
        "low-resolution-images",
        lowResolutionImages >= Math.max(5, Math.round(metrics.length * 0.2)) ? "warning" : "info",
        "low-resolution-images",
        `${lowResolutionImages} fotos estao com resolucao baixa para uma textura rica.`,
        "Use a maior resolucao disponivel na camera antes de gerar o modelo."
      )
    );
  }

  if (lowContrastImages > 0) {
    issues.push(
      createIssue(
        "low-contrast-images",
        "info",
        "low-contrast-images",
        `${lowContrastImages} fotos tem baixo contraste e podem prejudicar a localizacao de features.`,
        "Inclua mais textura visual ou varie ligeiramente os angulos para reforcar features locais."
      )
    );
  }

  if (overlapScore < 62) {
    issues.push(
      createIssue(
        "overlap-coverage",
        overlapScore < 40 ? "warning" : "info",
        "overlap-coverage",
        "A sequencia das fotos sugere pouca sobreposicao util entre quadros consecutivos.",
        "Caminhe mais devagar e mantenha 70% a 80% de sobreposicao entre as fotos."
      )
    );
  }

  if (sequenceScore < 65) {
    issues.push(
      createIssue(
        "sequence-integrity",
        "warning",
        "sequence-integrity",
        "A sequencia tem saltos ou repeticoes que enfraquecem a referencia espacial.",
        "Evite giros no mesmo ponto; avance pelo ambiente com deslocamento lateral constante."
      )
    );
  }

  if (neutralFrameScore < 55) {
    issues.push(
      createIssue(
        "neutral-balance",
        neutralFrameScore < 40 ? "warning" : "info",
        "neutral-balance",
        "A sequencia ficou com poucos quadros neutros para sustentar a geometria principal do ambiente.",
        "Mantenha a maioria das capturas em enquadramento neutro: chao, mobiliario/paredes e linha superior da cena."
      )
    );
  }

  if (anchorContinuityScore < 65) {
    issues.push(
      createIssue(
        "anchor-continuity",
        "warning",
        "anchor-continuity",
        "A repeticao de marcos visuais fortes ficou irregular ao longo da sequencia.",
        "Revisite sofás, painéis, portas e o núcleo central do ambiente a cada poucos quadros."
      )
    );
  }

  if (reflectionPenalty > 38) {
    issues.push(
      createIssue(
        "reflection-exposure",
        reflectionPenalty > 55 ? "warning" : "info",
        "reflection-exposure",
        "Parte da sequencia ficou muito apoiada em piso reflexivo ou vidro.",
        "Incline um pouco a camera para incluir mais paredes, mobiliario e marcos verticais nos mesmos quadros."
      )
    );
  }

  if (occlusionPenalty > 32) {
    issues.push(
      createIssue(
        "column-occlusion",
        occlusionPenalty > 50 ? "warning" : "info",
        "column-occlusion",
        "Ha varios quadros com oclusao lateral forte por coluna ou parede muito proxima.",
        "Afaste a camera das colunas ou deslize lateralmente para nao deixar a borda tomada por um unico elemento."
      )
    );
  }

  const flaggedPhotos = metrics.filter((metric) => metric.reasons.length > 0).map(toFlaggedPhoto).slice(0, 24);
  const scorePenalties =
    duplicateImages * 3 +
    blurryImages * 3.5 +
    darkImages * 2.5 +
    lowContrastImages * 1.5 +
    lowResolutionImages * 2 +
    Math.max(0, recommendedMinimumImages - metrics.length) * 0.3 +
    Math.max(0, 60 - coverageScore) * 0.35 +
    Math.max(0, 60 - overlapScore) * 0.25 +
    Math.max(0, 60 - sequenceScore) * 0.2 +
    Math.max(0, 60 - neutralFrameScore) * 0.25 +
    Math.max(0, 60 - anchorContinuityScore) * 0.3 +
    Math.max(0, reflectionPenalty - 32) * 0.3 +
    Math.max(0, occlusionPenalty - 28) * 0.35 +
    discardedImages * 1.2;
  const qualityScore = Math.max(0, Math.min(100, Math.round(100 - scorePenalties)));

  return {
    sceneType,
    qualityScore,
    reportUrl: null,
    attemptedProfiles: [],
    activeProfile: null,
    recommendedMinimumImages,
    summary: {
      totalImages: uploadImages.length,
      analyzedImages: metrics.length,
      averageMegapixels: round(averageMegapixels, 2),
      blurryImages,
      darkImages,
      lowContrastImages,
      lowResolutionImages,
      duplicateImages,
      normalizedImages,
      coverageScore,
      overlapScore,
      sequenceScore,
      keptImages,
      auxiliaryImages,
      discardedImages,
      neutralFrameScore,
      upwardFrameScore,
      downwardFrameScore,
      anchorContinuityScore,
      reflectionPenalty,
      occlusionPenalty
    },
    issues,
    recommendations: buildRecommendations(sceneType, metrics),
    flaggedPhotos,
    frames: metrics.map(createProcessedFrame),
    framesUsedInSparse: [],
    framesUsedInDense: [],
    resourceBudget: null,
    policyVersion: INTERIOR_POLICY_VERSION,
    policySnapshot: null,
    chunkStats: null,
    mergeConfidence: 0,
    publishMode: "rejected",
    confidenceLabel: "baixa",
    hardwareDowngrades: [],
    textureStats: null,
    atlasStats: null,
    interiorFaceCoverage: 0,
    exteriorNeutralizedFaces: 0,
    seamScore: 0,
    holeStats: null,
    renderability: {
      faithfulNonEmpty: false,
      selectedNonEmpty: false,
      checkedAt: null,
      reason: null
    },
    baselineComparison: null,
    colmapMatchStrategy: null,
    anchorLoopStats: null,
    candidateDecisionReason: null,
    failureCategory: null,
    failureReason: null,
    colmap: {
      backend: null,
      available: false,
      inputImages: uploadImages.length,
      registeredImages: 0,
      registeredRatio: 0,
      pointCount: 0,
      meanReprojectionError: null,
      meanTrackLength: null,
      meanObservationsPerRegImage: null,
      sparsePath: null,
      reason: null
    },
    geometry: {
      referenceFrameConfidence: 0,
      removedComponents: 0,
      removedFaces: 0,
      interiorVolumeStats: null
    },
    fallbacks: {
      pipeline: null,
      faithful: null
    }
  };
}

export function withFailureDiagnostics(
  diagnostics: JobDiagnostics | null,
  failureCategory: string,
  failureReason: string
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    failureCategory,
    failureReason
  };
}

export function withPipelineAttempt(
  diagnostics: JobDiagnostics | null,
  profile: PipelineProfile,
  markAsActive = true
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  const attemptedProfiles = diagnostics.attemptedProfiles.includes(profile)
    ? diagnostics.attemptedProfiles
    : [...diagnostics.attemptedProfiles, profile];

  return {
    ...diagnostics,
    attemptedProfiles,
    activeProfile: markAsActive ? profile : diagnostics.activeProfile,
    policySnapshot: diagnostics.policySnapshot
      ? {
          ...diagnostics.policySnapshot,
          effectiveProfile: markAsActive ? profile : diagnostics.policySnapshot.effectiveProfile
        }
      : diagnostics.policySnapshot
  };
}

export function withResourceBudgetDiagnostics(
  diagnostics: JobDiagnostics | null,
  resourceBudget: ResourceBudget
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    resourceBudget,
    policyVersion: INTERIOR_POLICY_VERSION,
    policySnapshot: createPolicySnapshot(resourceBudget)
  };
}

export function withHardwareDowngradeDiagnostics(
  diagnostics: JobDiagnostics | null,
  downgrade: HardwareDowngrade
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  const hardwareDowngrades = [...diagnostics.hardwareDowngrades, downgrade];
  return {
    ...diagnostics,
    hardwareDowngrades,
    policySnapshot: diagnostics.policySnapshot
      ? {
          ...diagnostics.policySnapshot,
          downgrades: [...diagnostics.policySnapshot.downgrades, downgrade]
        }
      : diagnostics.policySnapshot
  };
}

export function withPolicySnapshotDiagnostics(
  diagnostics: JobDiagnostics | null,
  patch: Partial<PipelinePolicySnapshot>
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  const policySnapshot = diagnostics.policySnapshot
    ? {
        ...diagnostics.policySnapshot,
        ...patch
      }
    : null;

  return {
    ...diagnostics,
    policySnapshot,
    policyVersion: policySnapshot?.version ?? diagnostics.policyVersion
  };
}

export function withPublicationDiagnostics(
  diagnostics: JobDiagnostics | null,
  patch: {
    publishMode?: PublishMode;
    confidenceLabel?: JobDiagnostics["confidenceLabel"];
    mergeConfidence?: number;
    framesUsedInSparse?: string[];
    framesUsedInDense?: string[];
    chunkStats?: JobDiagnostics["chunkStats"];
  }
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    publishMode: patch.publishMode ?? diagnostics.publishMode,
    confidenceLabel: patch.confidenceLabel ?? diagnostics.confidenceLabel,
    mergeConfidence: patch.mergeConfidence ?? diagnostics.mergeConfidence,
    framesUsedInSparse: patch.framesUsedInSparse ?? diagnostics.framesUsedInSparse,
    framesUsedInDense: patch.framesUsedInDense ?? diagnostics.framesUsedInDense,
    chunkStats: patch.chunkStats ?? diagnostics.chunkStats
  };
}

export function withGeometryDiagnostics(
  diagnostics: JobDiagnostics | null,
  geometryPatch: Partial<JobDiagnostics["geometry"]>
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    geometry: {
      ...diagnostics.geometry,
      ...geometryPatch
    }
  };
}

export function withColmapDiagnostics(
  diagnostics: JobDiagnostics | null,
  colmapPatch: Partial<JobDiagnostics["colmap"]>
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    colmap: {
      ...diagnostics.colmap,
      ...colmapPatch
    }
  };
}

export function withFallbackDiagnostics(
  diagnostics: JobDiagnostics | null,
  key: keyof JobDiagnostics["fallbacks"],
  value: string
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    fallbacks: {
      ...diagnostics.fallbacks,
      [key]: value
    }
  };
}

export function withArtifactDiagnostics(
  diagnostics: JobDiagnostics | null,
  patch: Pick<
    JobDiagnostics,
    | "textureStats"
    | "atlasStats"
    | "interiorFaceCoverage"
    | "exteriorNeutralizedFaces"
    | "seamScore"
    | "holeStats"
    | "renderability"
    | "baselineComparison"
    | "candidateDecisionReason"
  >
): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    ...patch
  };
}

export function withReportUrlDiagnostics(diagnostics: JobDiagnostics | null, reportUrl: string): JobDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  return {
    ...diagnostics,
    reportUrl
  };
}
