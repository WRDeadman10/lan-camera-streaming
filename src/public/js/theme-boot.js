/**
 * @file theme-boot.js
 * Loaded in the page head without "defer", so the colours are right from the first paint. theme.js does the rest.
 */
(function applyStoredTheme() {
  const root = document.documentElement;
  let theme = '';
  try {
    theme = localStorage.getItem('lancam_theme') || '';
  } catch (err) {
    // Storage blocked: the default theme is used.
  }
  if (['gryffindor', 'hufflepuff', 'ravenclaw', 'classic'].indexOf(theme) === -1) {
    theme = 'slytherin';
  }
  root.dataset.theme = theme;
  if (theme !== 'classic') {
    // The page contains the normal wording; it stays hidden until theme.js has replaced it, or for 2 seconds at most.
    root.classList.add('theme-pending');
    setTimeout(() => root.classList.remove('theme-pending'), 2000);
  }
}());
