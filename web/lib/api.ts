import { API_BASE_URL, authHeaders } from "./config";
import type {
  DatasetSummary,
  DatasetsResponse,
  PoliticianProfile,
  PoliticiansResponse,
} from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: string,
    message?: string,
  ) {
    super(message ?? `API ${status}`);
  }
}

async function jsonFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, text);
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export function listDatasets(params: {
  q?: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}): Promise<DatasetsResponse> {
  const qs = new URLSearchParams();
  if (params.q) qs.set("q", params.q);
  if (params.limit != null) qs.set("limit", String(params.limit));
  if (params.offset != null) qs.set("offset", String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return jsonFetch<DatasetsResponse>(`/datasets${suffix}`, {
    signal: params.signal,
  });
}

export function getDataset(
  packageId: string,
  signal?: AbortSignal,
): Promise<DatasetSummary> {
  return jsonFetch<DatasetSummary>(
    `/datasets/${encodeURIComponent(packageId)}`,
    { signal },
  );
}

export type { DatasetSummary };

export function listPoliticians(signal?: AbortSignal): Promise<PoliticiansResponse> {
  return jsonFetch<PoliticiansResponse>(`/politicians`, { signal });
}

export function getPolitician(
  slug: string,
  signal?: AbortSignal,
): Promise<PoliticianProfile> {
  return jsonFetch<PoliticianProfile>(
    `/politicians/${encodeURIComponent(slug)}`,
    { signal },
  );
}
