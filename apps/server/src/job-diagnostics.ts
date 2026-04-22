export interface FailureAssessment {
  category: string;
  reason: string;
  retryableWithSafeProfile: boolean;
}

function compactLogs(logs: string[]): string {
  return logs.join("\n").toLowerCase();
}

export function classifyMeshroomFailure(logs: string[], explicitError: string | null = null): FailureAssessment {
  const haystack = `${compactLogs(logs)}\n${(explicitError ?? "").toLowerCase()}`;

  if (haystack.includes("meshroom nao encontrado")) {
    return {
      category: "configuration",
      reason: "O executavel do Meshroom nao foi localizado nesta maquina.",
      retryableWithSafeProfile: false
    };
  }

  if (haystack.includes("envie ao menos 8 fotos")) {
    return {
      category: "input-coverage",
      reason: "O conjunto nao tem fotos suficientes para iniciar a reconstrucao.",
      retryableWithSafeProfile: false
    };
  }

  if (haystack.includes("depth map fusion gives an empty result") || haystack.includes("number of all valid depths in input depth maps: 0")) {
    return {
      category: "dense-reconstruction",
      reason:
        "A etapa de profundidade ficou vazia. Isso normalmente indica pouca paralaxe, superfícies lisas ou reflexivas, ou cobertura insuficiente do ambiente.",
      retryableWithSafeProfile: true
    };
  }

  if (haystack.includes("modulenotfounderror") || haystack.includes("no module named")) {
    return {
      category: "plugin-missing",
      reason: "Um plugin do Meshroom depende de um modulo Python que nao esta instalado nesta maquina.",
      retryableWithSafeProfile: false
    };
  }

  if (haystack.includes("cuda out of memory") || haystack.includes("cudamalloc failed") || haystack.includes("out of memory") && haystack.includes("gpu")) {
    return {
      category: "gpu-memory",
      reason: "A GPU ficou sem memoria durante o processamento. O perfil seguro usa resolucao reduzida.",
      retryableWithSafeProfile: true
    };
  }

  if (haystack.includes("nenhuma malha obj foi encontrada") || haystack.includes("falha na exportacao")) {
    return {
      category: "export",
      reason: "O pipeline terminou sem publicar uma malha OBJ final utilizavel.",
      retryableWithSafeProfile: true
    };
  }

  if (haystack.includes("texturizacao do meshroom nao gerou") || haystack.includes("textura fotografica")) {
    return {
      category: "texturing",
      reason: "A etapa de texturizacao terminou sem gerar OBJ/MTL com textura fotografica valida.",
      retryableWithSafeProfile: true
    };
  }

  if (haystack.includes("focal length") && haystack.includes("metadata is missing")) {
    return {
      category: "camera-metadata",
      reason: "As fotos estao sem metadados confiaveis de camera e isso enfraquece a estimativa inicial.",
      retryableWithSafeProfile: false
    };
  }

  if (haystack.includes("unexpected value for gps reference")) {
    return {
      category: "camera-metadata",
      reason: "As fotos vieram com metadados GPS invalidos, e o alinhamento automatico por GPS interrompeu a reconstrucao.",
      retryableWithSafeProfile: false
    };
  }

  if (haystack.includes("meshroom retornou codigo")) {
    return {
      category: "process",
      reason: "O Meshroom terminou com erro interno ou parametros que nao convergiram para este conjunto.",
      retryableWithSafeProfile: true
    };
  }

  return {
    category: "unknown",
    reason: explicitError ?? "O processamento falhou sem uma assinatura reconhecida no log.",
    retryableWithSafeProfile: false
  };
}
