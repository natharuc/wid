(() => {
  const key = 'wid.theme';
  const root = document.documentElement;
  const show = (dark) => {
    root.dataset.theme = dark ? 'business' : 'corporate';
  };
  let saved;
  try {
    saved = localStorage.getItem(key);
  } catch {
    // A browser may block storage; the button still works for this visit.
  }
  show(
    saved === 'business' ||
      (saved !== 'corporate' && matchMedia('(prefers-color-scheme: dark)').matches),
  );
  addEventListener('DOMContentLoaded', () => {
    const button = document.getElementById('theme');
    const update = () => button.setAttribute('aria-pressed', root.dataset.theme === 'business');
    update();
    button.addEventListener('click', () => {
      show(root.dataset.theme !== 'business');
      update();
      try {
        localStorage.setItem(key, root.dataset.theme);
      } catch {
        // The choice lasts for this visit.
      }
    });
  });
})();
