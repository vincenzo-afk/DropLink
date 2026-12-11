// Applied before first paint so the page never flashes the wrong theme.
try {
  document.documentElement.dataset.theme = localStorage.getItem('droplink:theme') || 'dark';
} catch (err) {
  /* storage blocked: keep the default */
}
