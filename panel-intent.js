export const SIDE_PANEL_INTENT_KEY = "wnacgSidePanelIntent";
export const SIDE_PANEL_INTENT_MESSAGE = "WNACG_SIDE_PANEL_INTENT";
export const SIDE_PANEL_INTENT_TTL_MS = 30_000;

// 窗口之间共用 session 键。锁住读改写，消费时只移除匹配的 requestId。
export function withPanelIntents(operation) {
  const run = async () => {
    const storage = chrome.storage.session;
    const stored = (await storage.get(SIDE_PANEL_INTENT_KEY))[SIDE_PANEL_INTENT_KEY];
    const intents = Array.isArray(stored) ? stored : stored ? [stored] : [];
    return operation(intents, async (remaining) => {
      if (remaining.length) await storage.set({ [SIDE_PANEL_INTENT_KEY]: remaining });
      else await storage.remove(SIDE_PANEL_INTENT_KEY);
    });
  };
  return globalThis.navigator?.locks ? navigator.locks.request(SIDE_PANEL_INTENT_KEY, run) : run();
}

export function isFreshPanelIntent(intent) {
  const age = Date.now() - intent?.createdAt;
  return age >= -5_000 && age <= SIDE_PANEL_INTENT_TTL_MS;
}
