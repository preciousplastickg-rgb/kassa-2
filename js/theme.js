// Theme and the side of «+» (SPEC §6.5). The early script in index.html applies the saved theme before the CSS.
export const THEME_KEY = 'kassa2:theme';

// 'auto' → no data-theme attribute (the media query decides); 'light' | 'dark' → <html data-theme>.
// The choice is mirrored to localStorage for the early script. Forced theme: every theme-color meta gets the
// --bg token; 'auto': each meta gets back its own data-auto value (set in index.html), so no colour lives in JS.
export function applyTheme(theme) {
  const root = document.documentElement;
  const forced = theme === 'light' || theme === 'dark';
  if (forced) root.setAttribute('data-theme', theme);
  else root.removeAttribute('data-theme');
  try {
    if (forced) localStorage.setItem(THEME_KEY, theme);
    else localStorage.removeItem(THEME_KEY);
  } catch {
    // private mode: the theme still applies for this session
  }
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const value = forced ? bg : meta.dataset.auto;
    if (value) meta.setAttribute('content', value);
  }
}

// body.plus-left for 'left' (the CSS rule .plus-left #plus already exists in app.css).
export function applyPlusSide(side) {
  document.body.classList.toggle('plus-left', side === 'left');
}
