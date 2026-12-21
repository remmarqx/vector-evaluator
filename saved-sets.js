// Sets run with "Record in Reports" off: their results kept in this browser (IndexedDB, standard in every browser), so
// the Set results page can show them after a reload or a restart of the app. The newest KEEP only; recorded sets live
// in the reports database instead.
const SavedSets = (() => {
  const KEEP = 10;
  const open = () => new Promise((ok, no) => {
    const r = indexedDB.open("vector-evaluator", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("sets", { keyPath: "key" });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  /** one transaction on the store: fn(store) gives a request, its result is returned once the transaction is done */
  async function run(mode, fn) {
    const db = await open();
    try {
      return await new Promise((ok, no) => {
        const t = db.transaction("sets", mode), req = fn(t.objectStore("sets"));
        t.oncomplete = () => ok(req?.result);
        t.onerror = t.onabort = () => no(t.error || new Error("browser storage refused"));
      });
    } finally { db.close(); }
  }
  /** every kept set, newest first: [{key, made, data, html}] */
  const list = async () => ((await run("readonly", (s) => s.getAll())) || []).sort((a, b) => b.made.localeCompare(a.made));
  return {
    list,
    get: (key) => run("readonly", (s) => s.get(key)),
    remove: (key) => run("readwrite", (s) => s.delete(key)),
    /** keep a set ({made, data, html}); returns its key. The oldest beyond KEEP go. */
    async put(set) {
      const key = `local-${set.made}`;
      await run("readwrite", (s) => s.put({ ...set, key }));
      for (const old of (await list()).slice(KEEP)) await run("readwrite", (s) => s.delete(old.key));
      return key;
    },
  };
})();
