// Records changed: js/store.js keeps them in memory (SPEC §12) and screens re-render.
// ledger.js and its composers (save.js, dict.js merge) call recordsChanged once their
// OUTERMOST transaction has committed. ids: the changed record ids; null: everything.
const listeners = new Set();

export function onRecordsChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function recordsChanged(ids = null) {
  for (const listener of [...listeners]) {
    try {
      listener(ids);
    } catch (error) {
      console.error(error);
    }
  }
}
