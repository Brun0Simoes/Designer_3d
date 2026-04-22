import type { CaptureSessionRecord, JobRecord, Preset, SystemStatus } from "./types";

async function parseResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `Erro ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) {
        message = body.error;
      }
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export async function fetchSystemStatus(): Promise<SystemStatus> {
  return parseResponse<SystemStatus>(await fetch("/api/system/status"));
}

export async function fetchJobs(): Promise<JobRecord[]> {
  const data = await parseResponse<{ jobs: JobRecord[] }>(await fetch("/api/jobs"));
  return data.jobs;
}

export async function fetchPresets(): Promise<Preset[]> {
  const data = await parseResponse<{ presets: Preset[] }>(await fetch("/api/presets"));
  return data.presets;
}

export async function saveMeshroomPath(meshroomExecutable: string): Promise<void> {
  await parseResponse(
    await fetch("/api/settings/engine", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ meshroomExecutable })
    })
  );
}

export async function createJob(input: {
  name: string;
  sceneType: string;
  files: File[];
}): Promise<JobRecord> {
  const formData = new FormData();
  formData.append("name", input.name);
  formData.append("sceneType", input.sceneType);
  for (const file of input.files) {
    formData.append("images", file, file.name);
  }

  return parseResponse<JobRecord>(
    await fetch("/api/jobs", {
      method: "POST",
      body: formData
    })
  );
}

export async function cancelJob(jobId: string): Promise<JobRecord> {
  return parseResponse<JobRecord>(
    await fetch(`/api/jobs/${jobId}/cancel`, {
      method: "POST"
    })
  );
}

export async function fetchCaptureSessions(): Promise<CaptureSessionRecord[]> {
  const data = await parseResponse<{ sessions: CaptureSessionRecord[] }>(await fetch("/api/capture-sessions"));
  return data.sessions;
}

export async function createCaptureSession(input: {
  name: string;
  sceneType: string;
}): Promise<CaptureSessionRecord> {
  return parseResponse<CaptureSessionRecord>(
    await fetch("/api/capture-sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(input)
    })
  );
}

export async function uploadCaptureImage(sessionId: string, file: File): Promise<CaptureSessionRecord> {
  const formData = new FormData();
  formData.append("image", file, file.name);

  return parseResponse<CaptureSessionRecord>(
    await fetch(`/api/capture-sessions/${sessionId}/images`, {
      method: "POST",
      body: formData
    })
  );
}

export async function removeCaptureImage(sessionId: string, imageId: string): Promise<CaptureSessionRecord> {
  return parseResponse<CaptureSessionRecord>(
    await fetch(`/api/capture-sessions/${sessionId}/images/${imageId}`, {
      method: "DELETE"
    })
  );
}

export async function generateFromCaptureSession(input: {
  sessionId: string;
  name: string;
  sceneType: string;
}): Promise<JobRecord> {
  return parseResponse<JobRecord>(
    await fetch(`/api/capture-sessions/${input.sessionId}/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        name: input.name,
        sceneType: input.sceneType
      })
    })
  );
}
