# Validacao tecnica e evidencias

## Dataset de referencia recente

O conjunto usado nos testes finais de interior tem 109 fotos. A pre-checagem do job `Teste15 preserva detalhes internos` registrou:

| Metrica | Valor |
| --- | --- |
| Score de fotos | 99/100 |
| Imagens mantidas | 104 |
| Imagens auxiliares | 4 |
| Imagens descartadas | 1 |
| Cobertura | 100/100 |
| Overlap | 100/100 |
| Sequencia | 100/100 |

O COLMAP validou o conjunto antes do Meshroom:

| Metrica | Valor |
| --- | --- |
| Imagens registradas | 105/108 |
| Razao registrada | 97.2% |
| Erro reprojetado | 1.20 px |
| Pontos sparse | 20.849 |
| Merge confidence | 0.786 |
| Publicacao prevista | best-effort |

Esses numeros indicam que a captura sustenta reconstrucao navegavel, mas ainda nao garante fechamento perfeito do ambiente inteiro. Por isso o sistema publica com confianca explicita quando necessario.

## Regressao corrigida: partes internas cortadas

Sintoma observado:

- piso com vazios;
- pilares parcialmente removidos;
- moveis cortados;
- modelo com textura, mas buracos internos artificiais.

Causa:

- a limpeza por componentes desconectados removeu ilhas UV validas;
- a malha fiel caiu de aproximadamente 2.52M faces para 1.01M faces;
- `removedFaces` ficou acima de 1.5M, gerando buracos.

Correcao:

- preservar componentes internos quando a fragmentacao for compativel com malha texturizada do Meshroom;
- manter materiais internos com `map_Kd`;
- neutralizar somente o exterior com `exterior_shell`;
- bloquear candidatos fieis sem textura fotografica.

Resultado depois da correcao:

| Campo | Antes | Depois |
| --- | ---: | ---: |
| Faces fieis | 1.015.703 | 2.523.264 |
| Faces removidas | 1.507.561 | 0 |
| Componentes removidos | 81.263 | 0 |
| Texturas | 5 | 5 |
| Cobertura interna | 1.0 | 1.0 |
| Risco de buraco grande | true | false |

## Evidencias textuais

A documentacao foi deixada sem imagens. As evidencias usadas para validar o estado atual ficam registradas como metricas e contratos de artefato:

- `selectedCandidate=faithful-web`;
- `textureCount=5`;
- `maxTextureSide=8192`;
- `webAtlasCount=5`;
- `interiorFaceCoverage=1`;
- `exteriorNeutralizedFaces=97.945`;
- `faces=2.523.264` no candidato fiel publicado;
- `texturedFaces=2.425.319`;
- `removedFaces=0`;
- `removedComponents=0`;
- `largeHoleRisk=false`.

Esses numeros sao mais objetivos do que screenshots para revisar regressao: se um futuro job voltar a cortar piso, pilar ou moveis por limpeza agressiva, `removedFaces`, `removedComponents` ou `largeHoleRisk` voltam a subir e o candidato deixa de ser equivalente ao baseline seguro.

## Checks executados

Comandos usados antes da publicacao:

```powershell
npm run test -w @designer3d/server
npm run check
npm run build
```

Status esperado:

- testes unitarios e integracao do servidor passam;
- TypeScript do frontend e backend passa;
- build Vite e build TypeScript do servidor passam;
- o warning de chunk grande no viewer e conhecido, porque `three.js` e loaders 3D ficam no chunk lazy `SceneViewer`.
