// «+» does what fits the open screen (SPEC §6, playbook principle 2). The shell resets the action before every
// screen renders; a screen that adds something of its own sets it while rendering.
const plus = () => document.getElementById('plus');
const DEFAULT = { label: 'Новая запись', run: null };
let current = DEFAULT;

export function setPlusAction({ label, run }) {
  current = { label, run };
  plus()?.setAttribute('aria-label', label);
  plus()?.setAttribute('title', label);
}

export function resetPlusAction() {
  current = DEFAULT;
  plus()?.setAttribute('aria-label', DEFAULT.label);
  plus()?.removeAttribute('title');
}

// The shell's click handler: a screen's own action, or null for the default (open /new).
export function plusAction() {
  return current.run;
}
