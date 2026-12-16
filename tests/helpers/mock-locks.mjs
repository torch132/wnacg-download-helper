export function createMockLocks() {
  const pending = new Map();
  return {
    request(name, options, run) {
      const callback = run || options;
      const previous = pending.get(name);
      if (previous && options?.ifAvailable) return Promise.resolve().then(() => callback(null));
      const next = (previous || Promise.resolve()).then(() => callback({ name }));
      const tail = next.catch(() => {});
      pending.set(name, tail);
      void tail.then(() => {
        if (pending.get(name) === tail) pending.delete(name);
      });
      return next;
    },
    async query() { return { held: [...pending.keys()].map((name) => ({ name })) }; },
    async flush() {
      await Promise.all(pending.values());
    }
  };
}
