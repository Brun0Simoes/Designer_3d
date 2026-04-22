import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appPort, localUrl } from "./config.js";
import type { RouteInfo, TailscaleInfo } from "./types.js";

const execFileAsync = promisify(execFile);

interface TailscaleStatusResponse {
  BackendState?: string;
  Self?: {
    DNSName?: string;
  };
}

interface TailscaleServeResponse {
  Web?: Record<
    string,
    {
      Handlers?: Record<
        string,
        {
          Proxy?: string;
        }
      >;
    }
  >;
}

async function getBinary(): Promise<string | null> {
  try {
    const result = await execFileAsync("where", ["tailscale"]);
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  } catch {
    return null;
  }
}

async function safeJsonCommand<T>(binary: string, args: string[]): Promise<T | null> {
  try {
    const result = await execFileAsync(binary, args, { timeout: 5000 });
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

export function findServeProxy(serveState: TailscaleServeResponse | null): string | null {
  if (!serveState?.Web) {
    return null;
  }

  for (const hostConfig of Object.values(serveState.Web)) {
    const proxy = hostConfig.Handlers?.["/"]?.Proxy;
    if (proxy) {
      return proxy;
    }
  }

  return null;
}

async function ensureServe(binary: string, existingProxy: string | null): Promise<void> {
  if (existingProxy === localUrl) {
    return;
  }

  if (existingProxy && existingProxy !== localUrl) {
    try {
      await execFileAsync(binary, ["serve", "reset"], { timeout: 10000 });
    } catch {
      // keep trying with best effort reconfiguration
    }
  }

  try {
    await execFileAsync(binary, ["serve", "--bg", "--yes", String(appPort)], { timeout: 10000 });
  } catch {
    // best effort only
  }
}

export async function getTailscaleInfo(): Promise<TailscaleInfo> {
  const binary = await getBinary();
  if (!binary) {
    return {
      installed: false,
      authenticated: false,
      backendState: null,
      magicDnsName: null,
      url: null,
      serveProxyTarget: null,
      available: false,
      detail: "Tailscale nao encontrado nesta maquina.",
      conflict: false
    };
  }

  const status = await safeJsonCommand<TailscaleStatusResponse>(binary, ["status", "--json"]);
  const backendState = status?.BackendState ?? null;
  const magicDnsName = status?.Self?.DNSName?.replace(/\.$/, "") ?? null;
  const authenticated = backendState === "Running" && Boolean(magicDnsName);

  let serveState = await safeJsonCommand<TailscaleServeResponse>(binary, ["serve", "status", "--json"]);
  let serveProxyTarget = findServeProxy(serveState);

  if (authenticated && serveProxyTarget !== localUrl) {
    await ensureServe(binary, serveProxyTarget);
    serveState = await safeJsonCommand<TailscaleServeResponse>(binary, ["serve", "status", "--json"]);
    serveProxyTarget = findServeProxy(serveState);
  }

  const available = authenticated && serveProxyTarget === localUrl;
  const conflict = authenticated && Boolean(serveProxyTarget) && serveProxyTarget !== localUrl;

  return {
    installed: true,
    authenticated,
    backendState,
    magicDnsName,
    url: magicDnsName ? `https://${magicDnsName}` : null,
    serveProxyTarget,
    available,
    conflict,
    detail: !authenticated
      ? "Tailscale instalado, mas sem tailnet ativa nesta maquina."
      : available
        ? `Tailscale Serve ativo apontando para ${localUrl}.`
        : conflict
          ? `Tailscale Serve aponta para ${serveProxyTarget}, nao para ${localUrl}.`
          : "Tailscale ativo, mas a rota da tailnet ainda nao esta ligada ao app local."
  };
}

export async function getRouteInfo(): Promise<RouteInfo[]> {
  const tailscale = await getTailscaleInfo();
  return [
    {
      label: "Localhost",
      url: localUrl,
      available: true,
      detail: "Acesso local na propria maquina."
    },
    {
      label: "Tailscale",
      url: tailscale.url ?? "indisponivel",
      available: tailscale.available,
      detail: tailscale.detail
    }
  ];
}
