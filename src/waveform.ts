import { isTauri } from "@tauri-apps/api/core";
import type { Snapshot } from "./types";
// Only this module knows the pinned Surfer bridge. No business code injects internal messages.
export class Waveform {
  frame!: HTMLIFrameElement;
  private events = new AbortController();
  private sequence = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  ready!: Promise<void>;
  onSnapshot: (s: Snapshot) => void = () => {};
  constructor(private container: HTMLElement) {
    this.mount();
  }
  reset() {
    this.events.abort();
    this.events = new AbortController();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Error("波形已关闭"));
    }
    this.pending.clear();
    this.frame.remove();
    this.mount();
  }
  private mount() {
    this.frame = document.createElement("iframe");
    this.frame.title = "Surfer waveform viewer";
    this.frame.src = `/surfer/index.html${isTauri() ? "?native=1" : ""}#dev`;
    this.container.append(this.frame);
    this.ready = new Promise((resolve, reject) => {
      const signal = this.events.signal;
      signal.addEventListener("abort", () => reject(Error("波形已关闭")), {
        once: true,
      });
      window.addEventListener(
        "message",
        (event) => {
          if (
            event.source !== this.frame.contentWindow ||
            event.origin !== location.origin ||
            event.data?.yard !== 1
          )
            return;
          const data = event.data;
          if (data.type === "ready") resolve();
          if (data.type === "fatal") reject(Error(data.error));
          if (data.type === "snapshot") this.onSnapshot(data.value);
          if (data.type === "response") {
            const pending = this.pending.get(data.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(data.id);
            if (data.error) pending.reject(Error(data.error));
            else pending.resolve(data.value);
          }
        },
        { signal },
      );
    });
  }
  async request(
    action: string,
    args: Record<string, unknown> = {},
  ): Promise<any> {
    const frame = this.frame;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.ready,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(Error("Surfer 启动超时；请检查 WASM 构建")),
            60000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    if (frame !== this.frame) throw Error("波形已关闭");
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`Surfer ${action} 超时`));
      }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      this.frame.contentWindow!.postMessage(
        { yard: 1, id, action, ...args },
        location.origin === "null" ? "*" : location.origin,
      );
    });
  }
}
