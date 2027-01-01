type Listener = () => void;

const g = globalThis as typeof globalThis & {
  __nexusInvListeners?: Map<number, Set<Listener>>;
};

const listeners: Map<number, Set<Listener>> = (g.__nexusInvListeners ??= new Map());

export function notifyInvChanged(id: number): void {
  const set = listeners.get(id);
  if (!set?.size) return;
  for (const fn of set) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function subscribeInvChanged(id: number, fn: Listener): () => void {
  let set = listeners.get(id);
  if (!set) {
    set = new Set();
    listeners.set(id, set);
  }
  set.add(fn);
  return () => {
    const s = listeners.get(id);
    if (!s) return;
    s.delete(fn);
    if (!s.size) listeners.delete(id);
  };
}
