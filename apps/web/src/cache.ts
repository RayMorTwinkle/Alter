// The last answers survive a restart in localStorage, so a cold start (the Android app after it was closed, a new tab) paints
// what it showed last time while the slow link fetches fresh data. Cleared on sign-out; storage failures just mean no cache.
const prefix = "alter.cache.v2:";
// Previous responses may include upstream IDs in settings, transcripts and debug traces.
try {
  for (const key of Object.keys(localStorage)) if (key.startsWith("alter.cache.v1:")) localStorage.removeItem(key);
} catch { /* unavailable */ }
const maxEntry = 512 * 1024;

export function readCache<T>(key: string): T | undefined {
  try {
    const text = localStorage.getItem(prefix + key);
    return text === null ? undefined : JSON.parse(text) as T;
  } catch { return undefined; }
}

export function writeCache(key: string, value: unknown) {
  try {
    const text = JSON.stringify(value);
    if (text.length <= maxEntry) localStorage.setItem(prefix + key, text);
  } catch { /* full or unavailable: the in-memory answer still works */ }
}

export function clearCache() {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch { /* unavailable */ }
}
