// Screens that replace or erase the whole database tell the shell to start over.
export const DATA_REPLACED = 'kassa2:data-replaced';

export function announceDataReplaced(path = '/') {
  window.dispatchEvent(new CustomEvent(DATA_REPLACED, { detail: { path } }));
}
