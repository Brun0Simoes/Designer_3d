import { useEffect, useRef, useState } from "react";

interface CameraCaptureModalProps {
  open: boolean;
  onClose: () => void;
  onCapture: (file: File) => Promise<void>;
}

export default function CameraCaptureModal({ open, onClose, onCapture }: CameraCaptureModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);

  useEffect(() => {
    if (!open) {
      stopStream();
      return;
    }

    let cancelled = false;
    const startCamera = async () => {
      try {
        stopStream();
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setCameraError(null);
      } catch (error) {
        setCameraError(error instanceof Error ? error.message : "Nao foi possivel abrir a camera.");
      }
    };

    void startCamera();

    return () => {
      cancelled = true;
      stopStream();
    };
  }, [open, facingMode]);

  function stopStream(): void {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }

  async function handleCapture(): Promise<void> {
    if (!videoRef.current || capturing) {
      return;
    }

    const video = videoRef.current;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    const context = canvas.getContext("2d");
    if (!context) {
      setCameraError("Nao foi possivel capturar a imagem da camera.");
      return;
    }

    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    setCapturing(true);

    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => {
            if (result) {
              resolve(result);
            } else {
              reject(new Error("Falha ao converter a foto."));
            }
          },
          "image/jpeg",
          0.92
        );
      });

      const file = new File([blob], `capture-${Date.now()}.jpg`, { type: "image/jpeg" });
      await onCapture(file);
    } catch (error) {
      setCameraError(error instanceof Error ? error.message : "Falha ao enviar a foto capturada.");
    } finally {
      setCapturing(false);
    }
  }

  if (!open) {
    return null;
  }

  return (
    <div className="camera-modal-backdrop" onClick={onClose}>
      <div className="camera-modal" onClick={(event) => event.stopPropagation()}>
        <div className="panel-header">
          <div>
            <p className="eyebrow">Captura guiada</p>
            <h2>Tire as fotos e elas vao entrando no rascunho.</h2>
          </div>
          <button type="button" onClick={onClose}>
            Fechar
          </button>
        </div>

        <div className="camera-frame">
          <video ref={videoRef} autoPlay playsInline muted />
        </div>

        {cameraError && <div className="notice notice-error">{cameraError}</div>}

        <div className="camera-actions">
          <button type="button" onClick={() => setFacingMode((value) => (value === "environment" ? "user" : "environment"))}>
            Trocar camera
          </button>
          <button type="button" className="accent" onClick={() => void handleCapture()} disabled={capturing}>
            {capturing ? "Enviando foto..." : "Tirar foto"}
          </button>
        </div>
      </div>
    </div>
  );
}
