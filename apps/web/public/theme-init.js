// Applies the saved theme before the first paint (a file, not an inline script: the CSP allows only 'self').
// Light is the default. 'system' follows Windows. The choice lives in this origin's storage only (src/lib/theme.ts).
;(function () {
  try {
    var t = localStorage.getItem('aia.theme')
    var dark = t === 'dark' || (t === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    if (dark) document.documentElement.setAttribute('data-theme', 'dark')
  } catch (e) {
    /* storage blocked: light */
  }
})()
