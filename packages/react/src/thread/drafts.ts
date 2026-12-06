// The text of a composer, kept per room in memory: across navigation, not across restarts.
// Make one store per signed-in session (a module-wide store would show one user's draft to the next).

export interface DraftStore {
  /** The draft of a room; "" when there is none. */
  get(roomId: string): string;
  /** Keeps the draft; an empty text clears it. */
  set(roomId: string, text: string): void;
  clear(roomId: string): void;
  clearAll(): void;
  /** Calls `cb` after any change. */
  subscribe(cb: () => void): () => void;
}

export function createDraftStore(): DraftStore {
  const drafts = new Map<string, string>();
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const cb of [...listeners]) cb();
  };
  return {
    get: (roomId) => drafts.get(roomId) ?? "",
    set(roomId, text) {
      if (text === "") return this.clear(roomId);
      if (drafts.get(roomId) === text) return;
      drafts.set(roomId, text);
      changed();
    },
    clear(roomId) {
      if (drafts.delete(roomId)) changed();
    },
    clearAll() {
      if (drafts.size === 0) return;
      drafts.clear();
      changed();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
  };
}
