import { Suspense, lazy, startTransition, useEffect, useMemo, useRef, useState, type InputHTMLAttributes } from "react";
import {
  cancelJob,
  createCaptureSession,
  createJob,
  fetchCaptureSessions,
  fetchJobs,
  fetchSystemStatus,
  generateFromCaptureSession,
  removeCaptureImage,
  uploadCaptureImage
} from "./api";
import CameraCaptureModal from "./CameraCaptureModal";
import type { CaptureSessionRecord, DiagnosticSeverity, JobRecord, JobStatus, SystemStatus } from "./types";

const SceneViewer = lazy(() => import("./SceneViewer"));

const directoryInputProps = { webkitdirectory: "" } as InputHTMLAttributes<HTMLInputElement>;

const statusLabels: Record<JobStatus, string> = {
  queued: "Na fila",
  validating: "Validando",
  running: "Processando",
  exporting: "Exportando",
  completed: "Concluido",
  rejected: "Rejeitado",
  failed: "Falhou",
  cancelled: "Cancelado"
};

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString("pt-BR") : "-";
}

function statusClass(status: JobStatus): string {
  if (status === "completed") return "pill success";
  if (status === "rejected") return "pill danger";
  if (status === "failed") return "pill danger";
  if (status === "cancelled") return "pill muted";
  return "pill warning";
}

function progressLabel(job: JobRecord): string {
  if (job.status === "completed") {
    return `${job.progress.totalSteps}/${job.progress.totalSteps} etapas`;
  }

  if (job.progress.activeStep <= 0) {
    return `${job.progress.completedSteps}/${job.progress.totalSteps} etapas`;
  }

  return `Etapa ${job.progress.activeStep} de ${job.progress.totalSteps}`;
}

function severityClass(severity: DiagnosticSeverity): string {
  if (severity === "error") return "pill danger";
  if (severity === "warning") return "pill warning";
  return "pill muted";
}

export default function App() {
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [captureSessions, setCaptureSessions] = useState<CaptureSessionRecord[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [activeCaptureSessionId, setActiveCaptureSessionId] = useState<string | null>(null);
  const [sceneType, setSceneType] = useState<"object" | "interior" | "exterior">("object");
  const [jobName, setJobName] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const directoryInputRef = useRef<HTMLInputElement | null>(null);

  const selectedJob = useMemo(() => {
    return jobs.find((job) => job.id === selectedJobId) ?? jobs[0] ?? null;
  }, [jobs, selectedJobId]);

  const meshroomReady = systemStatus?.meshroom.available ?? false;

  const activeCaptureSession = useMemo(() => {
    return (
      captureSessions.find((session) => session.id === activeCaptureSessionId) ??
      captureSessions.find((session) => session.status === "draft") ??
      null
    );
  }, [captureSessions, activeCaptureSessionId]);

  useEffect(() => {
    void refreshAll();
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshJobs();
    }, 5000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectedJobId && jobs[0]) {
      setSelectedJobId(jobs[0].id);
    }
  }, [jobs, selectedJobId]);

  useEffect(() => {
    if (!activeCaptureSessionId) {
      const latestDraft = captureSessions.find((session) => session.status === "draft");
      if (latestDraft) {
        setActiveCaptureSessionId(latestDraft.id);
      }
    }
  }, [captureSessions, activeCaptureSessionId]);

  useEffect(() => {
    if (!selectedJobId) {
      return;
    }

    const source = new EventSource(`/api/jobs/${selectedJobId}/events`);
    source.addEventListener("job", (event) => {
      const detail = JSON.parse((event as MessageEvent<string>).data) as { job: JobRecord };
      startTransition(() => {
        setJobs((current) => {
          const others = current.filter((job) => job.id !== detail.job.id);
          return [detail.job, ...others].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        });
      });
    });
    source.onerror = () => source.close();

    return () => {
      source.close();
    };
  }, [selectedJobId]);

  async function refreshAll(): Promise<void> {
    try {
      const [status, jobList, sessionList] = await Promise.all([
        fetchSystemStatus(),
        fetchJobs(),
        fetchCaptureSessions()
      ]);

      startTransition(() => {
        setSystemStatus(status);
        setJobs(jobList);
        setCaptureSessions(sessionList);
      });
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Falha ao carregar a plataforma.");
    }
  }

  async function refreshJobs(): Promise<void> {
    try {
      const [jobList, sessionList] = await Promise.all([fetchJobs(), fetchCaptureSessions()]);
      startTransition(() => {
        setJobs(jobList);
        setCaptureSessions(sessionList);
      });
    } catch {
      // polling best effort
    }
  }

  async function handleCreateJob(): Promise<void> {
    if (!selectedFiles.length) {
      setErrorMessage("Selecione fotos ou uma pasta de fotos antes de iniciar.");
      return;
    }

    try {
      setBusyMessage("Enviando fotos e criando job...");
      setErrorMessage(null);
      const created = await createJob({
        name: jobName,
        sceneType,
        files: selectedFiles
      });
      setJobName("");
      setSelectedFiles([]);
      setSelectedJobId(created.id);
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Falha ao criar a reconstrucao.");
    } finally {
      setBusyMessage(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      if (directoryInputRef.current) {
        directoryInputRef.current.value = "";
      }
    }
  }

  async function handleOpenCamera(): Promise<void> {
    try {
      setBusyMessage("Preparando sessao de captura...");
      setErrorMessage(null);
      let session = activeCaptureSession;
      if (!session || session.status !== "draft") {
        session = await createCaptureSession({
          name: jobName,
          sceneType
        });
        setActiveCaptureSessionId(session.id);
        setCaptureSessions((current) => [session!, ...current.filter((item) => item.id !== session!.id)]);
      }
      setCameraOpen(true);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Falha ao iniciar a camera.");
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleCapturedPhoto(file: File): Promise<void> {
    if (!activeCaptureSessionId) {
      throw new Error("Sessao de captura nao encontrada.");
    }

    const updated = await uploadCaptureImage(activeCaptureSessionId, file);
    setCaptureSessions((current) => [updated, ...current.filter((session) => session.id !== updated.id)]);
  }

  async function handleRemoveCaptureImage(imageId: string): Promise<void> {
    if (!activeCaptureSessionId) {
      return;
    }

    try {
      setBusyMessage("Removendo foto capturada...");
      setErrorMessage(null);
      const updated = await removeCaptureImage(activeCaptureSessionId, imageId);
      setCaptureSessions((current) => [updated, ...current.filter((session) => session.id !== updated.id)]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Falha ao remover a foto capturada.");
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleGenerateFromCapture(): Promise<void> {
    if (!activeCaptureSession) {
      return;
    }

    try {
      setBusyMessage("Enviando a sessao capturada para gerar o modelo 3D...");
      setErrorMessage(null);
      const created = await generateFromCaptureSession({
        sessionId: activeCaptureSession.id,
        name: jobName,
        sceneType
      });
      setSelectedJobId(created.id);
      setActiveCaptureSessionId(null);
      setCameraOpen(false);
      await refreshAll();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Falha ao gerar o modelo a partir da captura.");
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleCancel(jobId: string): Promise<void> {
    try {
      setBusyMessage("Cancelando job...");
      setErrorMessage(null);
      await cancelJob(jobId);
      await refreshJobs();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Falha ao cancelar o job.");
    } finally {
      setBusyMessage(null);
    }
  }

  return (
    <main className="app-shell">
      <section className="hero hero-simple">
        <div className="hero-copy">
          <p className="eyebrow">Designer 3D Local</p>
          <h1>Capture as fotos, revise e gere o modelo 3D.</h1>
        </div>
      </section>

      {busyMessage && <div className="notice notice-info">{busyMessage}</div>}
      {errorMessage && <div className="notice notice-error">{errorMessage}</div>}
      {!meshroomReady && (
        <div className="notice notice-error">
          Reconstrucao 3D bloqueada: o `meshroom_batch.exe` nao foi encontrado. Coloque o Meshroom em
          {" "}
          `E:\Designer_3d\Meshroom\meshroom_batch.exe`
          {" "}
          ou instale em um dos caminhos padrao do Windows.
        </div>
      )}

      <section className="dashboard-grid compact-grid">
        <article className="panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Captura</p>
              <h2>Novo processamento</h2>
            </div>
            <span className={systemStatus?.meshroom.available ? "pill success" : "pill warning"}>
              {systemStatus?.meshroom.available ? "Meshroom pronto" : "Configurar Meshroom"}
            </span>
          </div>

          {!systemStatus?.meshroom.available && (
            <div className="engine-box">
              <strong>Coloque o Meshroom na raiz do projeto ou em um caminho padrao do Windows.</strong>
              <p>{systemStatus?.meshroom.detail}</p>
            </div>
          )}

          <div className="form-grid">
            <label>
              Nome do job
              <input value={jobName} onChange={(event) => setJobName(event.target.value)} placeholder="Sala principal" />
            </label>
            <label>
              Tipo de cena
              <select value={sceneType} onChange={(event) => setSceneType(event.target.value as typeof sceneType)}>
                <option value="object">Objeto</option>
                <option value="interior">Interior</option>
                <option value="exterior">Exterior</option>
              </select>
            </label>
          </div>

          <div className="upload-bar">
            <button type="button" onClick={() => fileInputRef.current?.click()}>
              Selecionar fotos
            </button>
            <button type="button" onClick={() => directoryInputRef.current?.click()}>
              Selecionar pasta
            </button>
            <button type="button" onClick={() => void handleOpenCamera()}>
              Capturar fotos
            </button>
            <button type="button" className="accent" onClick={() => void handleCreateJob()} disabled={!meshroomReady}>
              Iniciar reconstrucao
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept=".jpg,.jpeg,.png"
            onChange={(event) => setSelectedFiles(Array.from(event.target.files ?? []))}
          />

          <input
            ref={directoryInputRef}
            type="file"
            multiple
            hidden
            accept=".jpg,.jpeg,.png"
            onChange={(event) => setSelectedFiles(Array.from(event.target.files ?? []))}
            {...directoryInputProps}
          />

          <div className="selection-summary selection-inline">
            <span>{selectedFiles.length} arquivos selecionados manualmente</span>
            <small>JPG, JPEG e PNG</small>
          </div>

          {activeCaptureSession?.status === "draft" && (
            <div className="capture-review">
              <div className="panel-header">
                <div>
                  <p className="eyebrow">Rascunho da captura</p>
                  <h2>{activeCaptureSession.images.length} fotos prontas para revisar</h2>
                </div>
                <div className="detail-actions">
                  <button type="button" onClick={() => void handleOpenCamera()}>
                    Continuar capturando
                  </button>
                  <button
                    type="button"
                    className="accent"
                    onClick={() => void handleGenerateFromCapture()}
                    disabled={!meshroomReady || activeCaptureSession.images.length < 8}
                  >
                    Gerar modelo 3D
                  </button>
                </div>
              </div>

              <div className="capture-grid">
                {activeCaptureSession.images.map((image) => (
                  <article className="capture-thumb" key={image.id}>
                    <img src={image.url} alt={image.originalName} loading="lazy" />
                    <div className="capture-thumb-bar">
                      <small>{image.originalName}</small>
                      <button type="button" onClick={() => void handleRemoveCaptureImage(image.id)}>
                        Remover
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )}
        </article>

        <article className="panel tutorial-panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Tutorial em loop</p>
              <h2>Como fazer e como nao fazer</h2>
            </div>
          </div>

          <div className="video-grid">
            <figure className="video-card">
              <video autoPlay loop muted playsInline preload="auto" src="/media/tutorial-do.mp4" />
              <figcaption>
                <span className="pill success">Como fazer</span>
              </figcaption>
            </figure>

            <figure className="video-card">
              <video autoPlay loop muted playsInline preload="auto" src="/media/tutorial-dont.mp4" />
              <figcaption>
                <span className="pill danger">Como nao fazer</span>
              </figcaption>
            </figure>
          </div>
        </article>
      </section>

      <section className="workspace-grid">
        <article className="panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Historico</p>
              <h2>Jobs de reconstrucao</h2>
            </div>
          </div>

          <div className="job-list">
            {jobs.length === 0 && <p>Nenhum job criado ainda.</p>}
            {jobs.map((job) => (
              <button
                type="button"
                key={job.id}
                className={`job-card ${selectedJob?.id === job.id ? "active" : ""}`}
                onClick={() => setSelectedJobId(job.id)}
              >
                <div className="job-card-top">
                  <strong>{job.name}</strong>
                  <span className={statusClass(job.status)}>{statusLabels[job.status]}</span>
                </div>
                <p>{job.currentStage}</p>
                <div className="progress-stack">
                  <div className="progress-track" aria-hidden="true">
                    <span style={{ width: `${job.progress.percent}%` }} />
                  </div>
                  <small>
                    {job.progress.percent}% - {progressLabel(job)}
                  </small>
                </div>
                <small>
                  {job.imageCount} fotos - {formatDate(job.createdAt)}
                </small>
              </button>
            ))}
          </div>
        </article>

        <article className="panel detail-panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Detalhes</p>
              <h2>{selectedJob?.name ?? "Selecione um job"}</h2>
            </div>
            {selectedJob && (
              <div className="detail-actions">
                {["queued", "validating", "running", "exporting"].includes(selectedJob.status) && (
                  <button type="button" onClick={() => void handleCancel(selectedJob.id)}>
                    Cancelar
                  </button>
                )}
                {selectedJob.manifest && (
                  <a className="link-button" href={selectedJob.manifest.downloadUrl}>
                    Baixar ZIP original
                  </a>
                )}
                {selectedJob.manifest?.faithfulAsset.type === "mesh" && selectedJob.manifest.faithfulAsset.glbUrl && (
                  <a className="link-button" href={selectedJob.manifest.faithfulAsset.glbUrl}>
                    Baixar GLB fiel
                  </a>
                )}
                {selectedJob.manifest?.faithfulAsset.type === "splat" && selectedJob.manifest.faithfulAsset.fallbackMesh?.glbUrl && (
                  <a className="link-button" href={selectedJob.manifest.faithfulAsset.fallbackMesh.glbUrl}>
                    Baixar GLB fiel
                  </a>
                )}
                {selectedJob.manifest?.cleanAsset.glbUrl && (
                  <a className="link-button" href={selectedJob.manifest.cleanAsset.glbUrl}>
                    Baixar GLB limpo
                  </a>
                )}
                {(selectedJob.manifest?.qualityReportUrl || selectedJob.diagnostics?.reportUrl) && (
                  <a className="link-button" href={selectedJob.manifest?.qualityReportUrl ?? selectedJob.diagnostics?.reportUrl ?? "#"}>
                    Relatorio
                  </a>
                )}
                {selectedJob.manifest?.textureReportUrl && (
                  <a className="link-button" href={selectedJob.manifest.textureReportUrl}>
                    Textura
                  </a>
                )}
                {selectedJob.manifest?.visualReportUrl && (
                  <a className="link-button" href={selectedJob.manifest.visualReportUrl}>
                    Visual
                  </a>
                )}
              </div>
            )}
          </div>

          {selectedJob ? (
            <>
              <div className="detail-grid">
                <div className="detail-item">
                  <span>Status</span>
                  <strong>{statusLabels[selectedJob.status]}</strong>
                </div>
                <div className="detail-item">
                  <span>Etapa</span>
                  <strong>{selectedJob.currentStage}</strong>
                </div>
                <div className="detail-item">
                  <span>Iniciado</span>
                  <strong>{formatDate(selectedJob.startedAt)}</strong>
                </div>
                <div className="detail-item">
                  <span>Finalizado</span>
                  <strong>{formatDate(selectedJob.finishedAt)}</strong>
                </div>
                <div className="detail-item">
                  <span>Perfil do pipeline</span>
                  <strong>{selectedJob.diagnostics?.activeProfile ?? "-"}</strong>
                </div>
                <div className="detail-item">
                  <span>Score das fotos</span>
                  <strong>
                    {selectedJob.diagnostics ? `${selectedJob.diagnostics.qualityScore}/100` : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Cobertura</span>
                  <strong>{selectedJob.diagnostics ? `${selectedJob.diagnostics.summary.coverageScore}/100` : "-"}</strong>
                </div>
                <div className="detail-item">
                  <span>Overlap</span>
                  <strong>{selectedJob.diagnostics ? `${selectedJob.diagnostics.summary.overlapScore}/100` : "-"}</strong>
                </div>
                <div className="detail-item">
                  <span>Frames mantidos</span>
                  <strong>
                    {selectedJob.diagnostics
                      ? `${selectedJob.diagnostics.summary.keptImages} + ${selectedJob.diagnostics.summary.auxiliaryImages} aux`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Registro COLMAP</span>
                  <strong>
                    {selectedJob.diagnostics?.colmap.available
                      ? `${Math.round(selectedJob.diagnostics.colmap.registeredRatio * 100)}%`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Erro reprojetado</span>
                  <strong>
                    {selectedJob.diagnostics?.colmap.meanReprojectionError !== null &&
                    selectedJob.diagnostics?.colmap.meanReprojectionError !== undefined
                      ? `${selectedJob.diagnostics.colmap.meanReprojectionError.toFixed(2)} px`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Publicacao</span>
                  <strong>{selectedJob.manifest?.publishMode ?? selectedJob.diagnostics?.publishMode ?? "-"}</strong>
                </div>
                <div className="detail-item">
                  <span>Candidato fiel</span>
                  <strong>{selectedJob.manifest?.selectedCandidate ?? selectedJob.diagnostics?.baselineComparison?.selectedCandidate ?? "-"}</strong>
                </div>
                <div className="detail-item">
                  <span>Cobertura interna</span>
                  <strong>
                    {selectedJob.diagnostics?.interiorFaceCoverage
                      ? `${Math.round(selectedJob.diagnostics.interiorFaceCoverage * 100)}%`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Textura web</span>
                  <strong>
                    {selectedJob.manifest?.viewerCompatibility
                      ? `${selectedJob.manifest.viewerCompatibility.maxTextureSide}px`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Confianca</span>
                  <strong>{selectedJob.manifest?.confidenceLabel ?? selectedJob.diagnostics?.confidenceLabel ?? "-"}</strong>
                </div>
                <div className="detail-item">
                  <span>Merge global</span>
                  <strong>
                    {selectedJob.diagnostics?.mergeConfidence
                      ? `${Math.round(selectedJob.diagnostics.mergeConfidence * 100)}%`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Chunks</span>
                  <strong>
                    {selectedJob.diagnostics?.chunkStats
                      ? `${selectedJob.diagnostics.chunkStats.validChunks}/${selectedJob.diagnostics.chunkStats.totalChunks}`
                      : "-"}
                  </strong>
                </div>
                <div className="detail-item">
                  <span>Orcamento</span>
                  <strong>
                    {selectedJob.diagnostics?.resourceBudget
                      ? `${selectedJob.diagnostics.resourceBudget.cpuThreads}/${selectedJob.diagnostics.resourceBudget.logicalThreads} CPU, RAM ${selectedJob.diagnostics.resourceBudget.ramCapGb} GB, VRAM ${selectedJob.diagnostics.resourceBudget.vramCapGb ?? "-"} GB`
                      : "-"}
                  </strong>
                </div>
              </div>

              <div className="job-progress-card">
                <div className="job-progress-copy">
                  <span className="eyebrow">Progresso do pipeline</span>
                  <strong>{selectedJob.currentStage}</strong>
                  <small>
                    {selectedJob.progress.percent}% - {progressLabel(selectedJob)}
                  </small>
                </div>
                <div className="progress-track progress-track-large" aria-hidden="true">
                  <span style={{ width: `${selectedJob.progress.percent}%` }} />
                </div>
              </div>

              {selectedJob.error && (
                <div className={selectedJob.status === "rejected" ? "notice notice-warning" : "notice notice-error"}>
                  {selectedJob.error}
                </div>
              )}

              {selectedJob.diagnostics && (
                <details className="diagnostics-card" open={selectedJob.status === "failed"}>
                  <summary className="panel-header">
                    <div>
                      <p className="eyebrow">Diagnostico</p>
                      <h3>Qualidade das fotos e do pipeline</h3>
                    </div>
                    <div className="detail-actions">
                      <span className="pill warning">
                        Tentativas: {selectedJob.diagnostics.attemptedProfiles.join(" -> ") || "-"}
                      </span>
                    </div>
                  </summary>

                  <div className="detail-grid">
                    <div className="detail-item">
                      <span>Fotos analisadas</span>
                      <strong>{selectedJob.diagnostics.summary.analyzedImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Media</span>
                      <strong>{selectedJob.diagnostics.summary.averageMegapixels} MP</strong>
                    </div>
                    <div className="detail-item">
                      <span>Escuras</span>
                      <strong>{selectedJob.diagnostics.summary.darkImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Baixa nitidez</span>
                      <strong>{selectedJob.diagnostics.summary.blurryImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Duplicadas</span>
                      <strong>{selectedJob.diagnostics.summary.duplicateImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Resolucao baixa</span>
                      <strong>{selectedJob.diagnostics.summary.lowResolutionImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Descartadas</span>
                      <strong>{selectedJob.diagnostics.summary.discardedImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Auxiliares</span>
                      <strong>{selectedJob.diagnostics.summary.auxiliaryImages}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Neutro</span>
                      <strong>{selectedJob.diagnostics.summary.neutralFrameScore}/100</strong>
                    </div>
                    <div className="detail-item">
                      <span>Vistas altas</span>
                      <strong>{selectedJob.diagnostics.summary.upwardFrameScore}/100</strong>
                    </div>
                    <div className="detail-item">
                      <span>Vistas baixas</span>
                      <strong>{selectedJob.diagnostics.summary.downwardFrameScore}/100</strong>
                    </div>
                    <div className="detail-item">
                      <span>Continuidade de ancoras</span>
                      <strong>{selectedJob.diagnostics.summary.anchorContinuityScore}/100</strong>
                    </div>
                    <div className="detail-item">
                      <span>Penalidade de reflexo</span>
                      <strong>{selectedJob.diagnostics.summary.reflectionPenalty}/100</strong>
                    </div>
                    <div className="detail-item">
                      <span>Penalidade de oclusao</span>
                      <strong>{selectedJob.diagnostics.summary.occlusionPenalty}/100</strong>
                    </div>
                    <div className="detail-item">
                      <span>COLMAP registrado</span>
                      <strong>
                        {selectedJob.diagnostics.colmap.available
                          ? `${selectedJob.diagnostics.colmap.registeredImages}/${selectedJob.diagnostics.colmap.inputImages}`
                          : "-"}
                      </strong>
                    </div>
                    <div className="detail-item">
                      <span>Pontos 3D</span>
                      <strong>{selectedJob.diagnostics.colmap.available ? selectedJob.diagnostics.colmap.pointCount : "-"}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Track medio</span>
                      <strong>
                        {selectedJob.diagnostics.colmap.meanTrackLength !== null &&
                        selectedJob.diagnostics.colmap.meanTrackLength !== undefined
                          ? selectedJob.diagnostics.colmap.meanTrackLength.toFixed(2)
                          : "-"}
                      </strong>
                    </div>
                    <div className="detail-item">
                      <span>Obs./imagem</span>
                      <strong>
                        {selectedJob.diagnostics.colmap.meanObservationsPerRegImage !== null &&
                        selectedJob.diagnostics.colmap.meanObservationsPerRegImage !== undefined
                          ? Math.round(selectedJob.diagnostics.colmap.meanObservationsPerRegImage)
                          : "-"}
                      </strong>
                    </div>
                    <div className="detail-item">
                      <span>Frames sparse</span>
                      <strong>{selectedJob.diagnostics.framesUsedInSparse.length}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Frames dense</span>
                      <strong>{selectedJob.diagnostics.framesUsedInDense.length}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Downgrades hardware</span>
                      <strong>{selectedJob.diagnostics.hardwareDowngrades.length}</strong>
                    </div>
                    <div className="detail-item">
                      <span>Politica</span>
                      <strong>{selectedJob.diagnostics.policyVersion}</strong>
                    </div>
                  </div>

                  {selectedJob.diagnostics.failureReason && (
                    <div className="notice notice-error">
                      <strong>{selectedJob.diagnostics.failureCategory ?? "Falha"}:</strong> {selectedJob.diagnostics.failureReason}
                    </div>
                  )}

                  {selectedJob.diagnostics.issues.length > 0 && (
                    <div className="diagnostic-issues">
                      {selectedJob.diagnostics.issues.map((issue) => (
                        <article key={issue.id} className="diagnostic-issue">
                          <div className="job-card-top">
                            <strong>{issue.message}</strong>
                            <span className={severityClass(issue.severity)}>{issue.severity}</span>
                          </div>
                          {issue.suggestion && <p>{issue.suggestion}</p>}
                        </article>
                      ))}
                    </div>
                  )}

                  {selectedJob.diagnostics.recommendations.length > 0 && (
                    <div className="diagnostic-list">
                      <p className="eyebrow">Recomendacoes</p>
                      <ul>
                        {selectedJob.diagnostics.recommendations.map((recommendation) => (
                          <li key={recommendation}>{recommendation}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {selectedJob.diagnostics.hardwareDowngrades.length > 0 && (
                    <div className="diagnostic-list">
                      <p className="eyebrow">Downgrades de hardware</p>
                      <ul>
                        {selectedJob.diagnostics.hardwareDowngrades.map((downgrade) => (
                          <li key={`${downgrade.stage}-${downgrade.at}`}>
                            {downgrade.stage}: {downgrade.from} -&gt; {downgrade.to} | {downgrade.reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {selectedJob.diagnostics.flaggedPhotos.length > 0 && (
                    <div className="diagnostic-list">
                      <p className="eyebrow">Fotos com ressalvas</p>
                      <ul>
                        {selectedJob.diagnostics.flaggedPhotos.slice(0, 8).map((photo) => (
                          <li key={photo.fileName}>
                            {photo.originalName}: {photo.reasons.join(", ")}
                            {photo.duplicateOf ? ` | duplicada de ${photo.duplicateOf}` : ""}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {selectedJob.diagnostics.frames.length > 0 && (
                    <div className="diagnostic-list">
                      <p className="eyebrow">Pre-processamento</p>
                      <ul>
                        {selectedJob.diagnostics.frames
                          .filter((frame) => frame.decision !== "kept")
                          .slice(0, 10)
                          .map((frame) => (
                            <li key={frame.fileName}>
                              {frame.originalName}: {frame.decision} | {frame.classification}
                              {frame.isAnchor ? " | ancora" : ""}
                              {frame.reasons.length ? ` | ${frame.reasons.join(", ")}` : ""}
                            </li>
                          ))}
                      </ul>
                    </div>
                  )}
                </details>
              )}

              <Suspense fallback={<div className="viewer-card">Carregando visualizador 3D...</div>}>
                <SceneViewer manifest={selectedJob.manifest} title={selectedJob.name} sceneType={selectedJob.sceneType} />
              </Suspense>

              <details className="logs-card">
                <summary className="panel-header">
                  <div>
                    <p className="eyebrow">Logs</p>
                    <h3>Ultimas linhas</h3>
                  </div>
                </summary>
                <pre>{selectedJob.logs.join("\n")}</pre>
              </details>
            </>
          ) : (
            <p>Escolha um job para ver logs, viewer 3D e downloads.</p>
          )}
        </article>
      </section>

      <CameraCaptureModal open={cameraOpen} onClose={() => setCameraOpen(false)} onCapture={handleCapturedPhoto} />
    </main>
  );
}
