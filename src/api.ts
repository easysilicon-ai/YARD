import { invoke, convertFileSrc, isTauri } from "@tauri-apps/api/core";
import type { JobProgress, JobSnapshot } from "./types";
export async function rpc<T>(
  manifest: string,
  action: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const request = { manifest, action, ...args };
  if (isTauri()) return invoke<T>("yard_rpc", { request });
  const result = await (
    await fetch("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    })
  ).json();
  if (result.error) throw Error(result.error);
  return result.result as T;
}
export function waveURL(path: string): string {
  return isTauri()
    ? convertFileSrc(path)
    : `/api/wave?path=${encodeURIComponent(path)}`;
}

export class JobCancelled extends Error {
  constructor() {
    super("任务已取消");
    this.name = "JobCancelled";
  }
}

async function jobStart(request: Record<string, unknown>): Promise<string> {
  if (isTauri()) return invoke<string>("yard_job_start", { request });
  const response = await fetch("/api/job/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!response.ok) throw Error(await response.text());
  return ((await response.json()) as JobSnapshot).id;
}

async function jobStatus<T>(id: string): Promise<JobSnapshot<T>> {
  if (isTauri()) return invoke<JobSnapshot<T>>("yard_job_status", { id });
  const response = await fetch(`/api/job/status?id=${encodeURIComponent(id)}`, {
    cache: "no-store",
  });
  if (!response.ok) throw Error(`后台任务状态读取失败：${response.status}`);
  return response.json();
}

export async function cancelJob(id: string): Promise<void> {
  if (isTauri()) {
    await invoke("yard_job_cancel", { id });
    return;
  }
  const response = await fetch(`/api/job/cancel?id=${encodeURIComponent(id)}`, {
    method: "POST",
  });
  if (!response.ok) throw Error(`后台任务取消失败：${response.status}`);
}

export async function runJob<T>(
  manifest: string,
  action: string,
  args: Record<string, unknown> = {},
  options: {
    signal?: AbortSignal;
    onStart?: (id: string) => void;
    onProgress?: (progress: JobProgress) => void;
  } = {},
): Promise<T> {
  if (options.signal?.aborted) throw new JobCancelled();
  const id = await jobStart({ manifest, action, ...args });
  options.onStart?.(id);
  let cancellationSent = false;
  const cancel = () => {
    if (cancellationSent) return;
    cancellationSent = true;
    void cancelJob(id);
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (options.signal?.aborted) cancel();
      const state = await jobStatus<T>(id);
      options.onProgress?.(state.progress);
      if (state.status === "completed") return state.result as T;
      if (state.status === "cancelled") throw new JobCancelled();
      if (state.status === "failed") {
        throw Error(
          `${state.error ?? "后台任务失败"}${state.logTail ? `\n${state.logTail}` : ""}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  } finally {
    options.signal?.removeEventListener("abort", cancel);
  }
}
