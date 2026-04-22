# Arquitetura tecnica

Este documento descreve como o Designer 3D Local transforma um conjunto de fotos em um modelo navegavel.

## Componentes

| Camada | Arquivo/pasta principal | Responsabilidade |
| --- | --- | --- |
| UI | `apps/web/src/App.tsx` | Upload, captura, historico, status e acoes de job |
| Viewer | `apps/web/src/SceneViewer.tsx` | Carregar OBJ/MTL/GLB, orbit, pan, zoom, reset e fullscreen |
| API | `apps/server/src/app.ts` | Rotas HTTP, upload multipart, static artifacts e SSE |
| Orquestracao | `apps/server/src/job-manager.ts` | Fila, subprocessos, recovery, publicacao e manifest |
| Pre-processamento | `apps/server/src/photo-analysis.ts` | Score das fotos, classificacao e frame filtering |
| COLMAP | `apps/server/src/colmap.ts` + `apps/server/scripts/run_colmap_capture.py` | Localizacao, chunks, registro e metricas geometricas |
| Meshroom | `apps/server/src/meshroom.ts` | Geracao dos argumentos/presets do Meshroom |
| Limpeza | `apps/server/src/mesh-cleaner.ts` | Preservar interior, neutralizar exterior, referencia espacial |
| Textura web | `apps/server/src/texture-web-optimizer.ts` | Gerar copia web-safe do OBJ/MTL com atlas ate 8192 |
| Candidatos | `apps/server/src/artifact-candidate-evaluator.ts` | Escolher artefato principal sem regressao visual |

## Fluxo de job

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Fastify API
  participant P as Photo Analysis
  participant C as pycolmap
  participant M as Meshroom
  participant E as Evaluator
  participant V as Viewer

  B->>A: POST /api/jobs multipart
  A->>P: analyzeInputPhotos(inputDir)
  P-->>A: diagnostics + frame decisions
  A->>C: run_colmap_capture.py
  C-->>A: registered ratio, reprojection error, chunks
  A->>M: meshroom_batch.exe
  M-->>A: OBJ, MTL, textures, cache
  A->>E: evaluateArtifactCandidates()
  E-->>A: selectedCandidate + reports
  A-->>B: Job completed + manifest
  B->>V: Load faithfulAsset OBJ/MTL
```

## Politica de publicacao

A aplicacao nao deve publicar um resultado ruim como final. A decisao usa:

- score das fotos;
- razao de imagens registradas pelo COLMAP;
- erro reprojetado;
- confianca de merge/chunks;
- existencia de OBJ/MTL com `map_Kd`;
- renderabilidade do artefato;
- cobertura texturizada interna;
- risco de buracos por remocao de faces.

Estados publicos:

- `completed + final`: geometria e referencia espacial fortes.
- `completed + best-effort`: maior componente reconhecivel e navegavel, mas sem todos os gates finais.
- `rejected`: nao ha suporte geometrico minimo.
- `failed`: erro operacional ou dependencia quebrada.

## Preservacao de interiores

O Meshroom pode gerar muitas ilhas UV. Em interiores texturizados isso nao significa ruido; pode ser uma parede, pilar ou movel separado por costura de textura. Por isso, o `mesh-cleaner` preserva componentes quando a fragmentacao esta acima do limiar esperado para uma sala texturizada.

Regra aplicada:

- se `sceneType !== "interior"`, usa filtragem normal por componente;
- se `sceneType === "interior"` e ha milhares de componentes, preserva as faces;
- depois classifica faces externas pela posicao/normal e troca o material para `exterior_shell`;
- faces internas mantem os materiais texturizados originais com `map_Kd`.

## Orçamento de hardware

O modo atual foi ajustado para "maximo noturno" seguro:

- CPU: ate 14 threads logicas em maquinas de 16 threads;
- RAM: teto operacional entre 22 e 24 GB;
- VRAM: teto de referencia 6.2 GB para RTX 3070;
- COLMAP: `max_image_size=2000` no perfil seguro;
- Meshroom: `DepthMap.downscale` e `maxTCams` ajustados por pressao de recurso.

O objetivo e usar a maquina de forma agressiva sem travar o Windows.

## Contrato do manifesto

`GET /api/jobs/:id/model` retorna:

```json
{
  "type": "obj",
  "faithfulAsset": {
    "type": "mesh",
    "objUrl": "/api/jobs/<id>/artifacts/model/model-web.obj",
    "mtlUrl": "/api/jobs/<id>/artifacts/model/model-web.mtl",
    "glbUrl": null,
    "fileName": "model-web.obj"
  },
  "realAsset": {},
  "cleanAsset": {},
  "selectedCandidate": "faithful-web",
  "qualityReportUrl": "...",
  "textureReportUrl": "...",
  "visualReportUrl": "...",
  "publishMode": "best-effort",
  "confidenceLabel": "media"
}
```

O viewer prioriza `faithfulAsset`. `realAsset` e diagnostico secundario. `cleanAsset` so aparece quando a cena estruturada passa no gate espacial.
