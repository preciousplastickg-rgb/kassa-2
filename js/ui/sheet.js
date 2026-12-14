import { pushOverlay } from '../nav.js';
import { el } from './dom.js';

const DISMISS_PX = 96;
const DISMISS_SPEED = 0.5; // px per ms
// The nearest one counts: a list inside the panel, else the panel itself (it scrolls when
// its content is taller than 88dvh — a long list of options, a short or turned screen).
const SCROLLERS = '.picker-list, .edit-sheet, .sheet-panel';

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// Focus rings inside sheets only once the keyboard is used (Tab): WebKit also draws
// them for a focus set by code — showModal() on ✕, opening.js putting the focus back
// on a pill — where nobody asked for one (css/app.css, playbook ux.md).
const root = document.documentElement;
document.addEventListener('keydown', (event) => {
  if (event.key === 'Tab') root.dataset.keyboard = 'true';
}, true);
document.addEventListener('pointerdown', () => {
  delete root.dataset.keyboard;
}, true);

// The iPhone keyboard over a sheet (по просьбе пользователя, этап 6): a typed field in a
// sheet opens the system keyboard, and iOS then shrinks or pans the visible part of the
// screen. A sheet anchored to the bottom of the screen and taller than what was left
// slid up: its head and field went above the screen, only its empty lower part showed.
// Two parts. (1) A sheet that focuses its field by itself is put at its place first
// (ready() below): a field focused mid-slide is seen by WebKit and iOS below the screen,
// and the page is panned for it. (2) Once a keyboard is really there (visualViewport
// shorter than before by more than KEYBOARD_PX) the sheet whose typed field has the focus
// gets dialog[data-vv], with --vv-top / --vv-height on html (the visualViewport rectangle,
// in the coordinates of position: fixed): it takes the visible part, its panel at the
// bottom of it, above the keyboard, no taller than it (css/app.css). Other sheets, one
// opened over it included, keep their own place. It lets go when a visualViewport event
// says the keyboard is down, when that sheet closes, or LET_GO_MS after the focus left
// its field: a tap on a row blurs the field first, and the sheet must not move under the
// finger before the tap lands. No keyboard (a computer, a hardware keyboard, Android,
// where the page itself gets shorter) — nothing changes. Without visualViewport neither.
const viewport = window.visualViewport ?? null;
const TYPED = new Set(['text', 'search', 'tel', 'number', 'email', 'url', 'password']);
const KEYBOARD_PX = 80; // less than any keyboard: the visible part shrank by a keyboard
const LET_GO_MS = 700; // longer than the keyboard takes to go down
let held = null; // the sheet laid out above the keyboard
let fullHeight = 0; // the visible height before the keyboard came up
let letGo = 0;

function typedFocus() {
  const node = document.activeElement;
  if (node?.tagName === 'TEXTAREA') return true;
  return node?.tagName === 'INPUT' && TYPED.has(node.type);
}

// The open sheet whose typed field has the focus, or null.
function typedSheet() {
  return typedFocus() ? document.activeElement.closest('dialog.sheet[open]') : null;
}

function hold(dialog) {
  if (held && held !== dialog) delete held.dataset.vv;
  held = dialog;
  root.style.setProperty('--vv-top', `${Math.max(0, viewport.offsetTop)}px`);
  root.style.setProperty('--vv-height', `${viewport.height}px`);
  dialog.dataset.vv = '';
}

function releaseViewport() {
  clearTimeout(letGo);
  letGo = 0;
  if (!held) return;
  delete held.dataset.vv;
  held = null;
  root.style.removeProperty('--vv-top');
  root.style.removeProperty('--vv-height');
}

// event: a visualViewport resize or scroll, a focusin; none after a focusout or a close.
function syncViewport(event) {
  if (!viewport) return;
  if (held && !held.open) releaseViewport();
  const sheet = typedSheet();
  if (!sheet && !held) return;
  if (!held) fullHeight = Math.max(viewport.height, root.clientHeight);
  const keyboard = viewport.height + KEYBOARD_PX < fullHeight;
  const fromViewport = event?.target === viewport;
  if (sheet) {
    clearTimeout(letGo);
    letGo = 0;
    if (keyboard) hold(sheet);
    else if (held && fromViewport) releaseViewport(); // the keyboard went, the field kept the focus
    return;
  }
  // The focus left the field: the sheet keeps its place until the keyboard is down.
  if (!keyboard && fromViewport) {
    releaseViewport();
    return;
  }
  if (keyboard) hold(held);
  if (!letGo) {
    letGo = setTimeout(() => {
      letGo = 0;
      if (!typedSheet()) releaseViewport();
    }, LET_GO_MS);
  }
}

// The same keyboard on a screen (поиск «Журнала» и «Справочников», «Заметка» формы): iOS
// scrolls these fields above the keyboard by itself. The app's page never scrolls (body
// overflow: hidden, #app is the screen), so whatever iOS scrolled goes back once a keyboard
// was seen over such a field and no typed field has the focus any more — iOS 26 has been
// seen leaving the whole page shifted up after the keyboard. Only after a keyboard, and
// not in a page zoomed by two fingers (on iOS scrollX/Y follow that zoom too).
let screenKeyboard = false;

function settlePage() {
  if (typedFocus()) {
    if (viewport.height + KEYBOARD_PX < root.clientHeight) screenKeyboard = true;
    return;
  }
  if (!screenKeyboard || Math.abs(viewport.scale - 1) > 0.01) return;
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  if (viewport.height + KEYBOARD_PX >= root.clientHeight) screenKeyboard = false;
}

if (viewport) {
  viewport.addEventListener('resize', settlePage);
  viewport.addEventListener('resize', syncViewport);
  viewport.addEventListener('scroll', syncViewport);
  document.addEventListener('focusin', syncViewport);
  // On focusout the next element is not focused yet: look once the focus has moved.
  document.addEventListener('focusout', () => setTimeout(syncViewport, 0));
}

// Pull the sheet down to close it: from its head, or from a list scrolled to the top.
function dragToDismiss(dialog, panel, dismiss) {
  let drag = null;
  panel.addEventListener('touchstart', (event) => {
    drag = null;
    if (event.touches.length !== 1) return;
    const scroller = event.target.closest(SCROLLERS);
    if (scroller && scroller.scrollTop > 0) return;
    if (event.target.closest('input[type="range"]')) return;
    drag = { y: event.touches[0].clientY, x: event.touches[0].clientX, state: 'pending', samples: [] };
  }, { passive: true });

  panel.addEventListener('touchmove', (event) => {
    if (!drag || drag.state === 'off') return;
    const touch = event.touches[0];
    const dy = touch.clientY - drag.y;
    const dx = touch.clientX - drag.x;
    if (drag.state === 'pending') {
      if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
      if (dy <= 0 || Math.abs(dx) > dy) {
        drag.state = 'off';
        return;
      }
      drag.state = 'drag';
      drag.y = touch.clientY;
      panel.style.animation = 'none';
    }
    event.preventDefault();
    const offset = Math.max(0, touch.clientY - drag.y);
    drag.offset = offset;
    drag.samples.push({ y: touch.clientY, t: event.timeStamp });
    if (drag.samples.length > 5) drag.samples.shift();
    panel.style.transform = `translateY(${offset}px)`;
    dialog.style.setProperty('--backdrop', String(Math.max(0, 0.4 - offset / 1200)));
  }, { passive: false });

  const end = () => {
    if (drag?.state !== 'drag') {
      drag = null;
      return;
    }
    const { offset = 0, samples } = drag;
    drag = null;
    const first = samples[0];
    const last = samples.at(-1);
    const speed = first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
    if (offset > DISMISS_PX || speed > DISMISS_SPEED) {
      dismiss();
      return;
    }
    panel.style.transform = '';
    dialog.style.removeProperty('--backdrop');
    panel.animate([{ transform: `translateY(${offset}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
  };
  panel.addEventListener('touchend', end);
  panel.addEventListener('touchcancel', end);
}

// Bottom sheet on a native <dialog>: focus trap, Esc and inert background for free.
// Returns { close, node, ready }; onClose fires once with the value passed to close().
// A choice closes the sheet at once; ✕, a tap outside, a pull down and the back
// button slide it away.
export function openSheet({ title, body, onClose, tall = false }) {
  const dialog = el('dialog', { class: `sheet${tall ? ' tall' : ''}`, 'aria-label': title });
  let result;
  let leaving = false;

  function close(value) {
    result = value;
    if (dialog.open) dialog.close();
  }

  function dismiss() {
    if (leaving || !dialog.open) return;
    if (reducedMotion.matches) {
      close();
      return;
    }
    leaving = true;
    const from = getComputedStyle(panel).transform;
    panel.style.animation = 'none';
    dialog.style.setProperty('--backdrop', '0');
    panel.animate([{ transform: from === 'none' ? 'translateY(0)' : from }, { transform: 'translateY(100%)' }], {
      duration: 200, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards',
    }).finished.then(() => close(), () => close());
  }

  const panel = el('div', { class: 'sheet-panel', tabindex: '-1' },
    el('div', { class: 'sheet-grabber', 'aria-hidden': 'true' }),
    el('div', { class: 'sheet-head' },
      el('h2', {}, title),
      el('button', { class: 'icon-button', type: 'button', 'aria-label': 'Закрыть', onClick: dismiss }, '✕')),
    body);
  dialog.append(panel);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dismiss();
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  let release = () => {};
  dialog.addEventListener('close', () => {
    dialog.remove();
    // A field removed with its sheet sends no focusout in every engine.
    syncViewport();
    release();
    onClose?.(result);
  });
  dragToDismiss(dialog, panel, dismiss);
  document.body.append(dialog);
  dialog.showModal();
  // The focus goes to the window itself, not to ✕ (playbook ux.md); a field the body
  // focused on purpose keeps it.
  if (!body?.contains?.(document.activeElement)) panel.focus({ preventScroll: true });
  release = pushOverlay(dismiss);
  // ready(): the panel at its place at once, for a sheet that focuses its field itself —
  // a field focused while the panel still slides in is below the screen for WebKit and
  // iOS, and they scroll the sheet and pan the page to it (see the keyboard above).
  const ready = () => {
    for (const animation of panel.getAnimations()) animation.finish();
  };
  return { close, node: dialog, ready };
}
