type Call<T> = { resolve(value: T): void; reject(error: Error): void };

export class PendingRpc<T, State extends { peer: object }, Key = string> {
  private calls = new Map<Key, State & Call<T>>();

  get(key: Key) { return this.calls.get(key); }

  request(key: Key, state: State, ms: number, timeout: Error, send: () => void,
    options?: { signal?: AbortSignal; cancelled: Error; cancel(): void }) {
    return new Promise<T>((resolve, reject) => {
      if (options?.signal?.aborted) return reject(options.cancelled);
      const cleanup = () => {
        this.calls.delete(key);
        clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
      };
      const stop = (error: Error) => {
        cleanup();
        reject(error);
        try { options?.cancel(); } catch { /* The peer may already be gone. */ }
      };
      const abort = () => stop(options!.cancelled);
      const timer = setTimeout(() => stop(timeout), ms);
      this.calls.set(key, { ...state, resolve(value) { cleanup(); resolve(value); }, reject(error) { cleanup(); reject(error); } });
      options?.signal?.addEventListener("abort", abort, { once: true });
      try { send(); } catch (error) { cleanup(); reject(error); }
    });
  }

  disconnect(peer: State["peer"], error: Error) {
    for (const call of this.calls.values()) if (call.peer === peer) call.reject(error);
  }
}
