# Checkpoint - Teste5 interior best-effort

- Job: `20260417144802-iob5dd`
- Nome: `Teste5 nitidez safe retry`
- Status: `completed`
- Modo publicado: `best-effort`
- Confianca: `media`
- Imagens COLMAP: `104/108` registradas (`96.3%`)
- Erro medio COLMAP: `1.21 px`
- Pontos sparse COLMAP: `22362`
- Frame de referencia: confianca `0.82`
- Artefatos principais:
  - `jobs/20260417144802-iob5dd/artifacts/model/texturedMesh.glb`
  - `jobs/20260417144802-iob5dd/artifacts/model/texturedMesh-faithful.glb`
  - `jobs/20260417144802-iob5dd/artifacts/model/clean-layout.glb`
  - `jobs/20260417144802-iob5dd/artifacts/model/quality-report.json`
  - `jobs/20260417144802-iob5dd/artifacts/model/original.zip`

## Estado visual aprovado

- O ambiente ficou reconhecivel e navegavel no viewer.
- A malha principal deixou de ser apenas pontilhada e passou a abrir como reconstrucao fiel.
- O backend conseguiu recuperar/publicar o resultado mesmo depois do crash anterior de textura grande.

## Pendencias para o proximo teste

- Como e uma reconstrucao interna, o lado externo deve manter apenas forma neutra, sem textura fotografica.
- O interior ainda tem buracos e partes faltando; a limpeza nao pode remover piso/teto/superficies internas amplas.
- A textura ainda esta fragmentada; o proximo preset deve priorizar preenchimento e blend mais estavel, mesmo com menos nitidez local.
