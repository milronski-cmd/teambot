// TeamBot website: the light/dark toggle (follows the system until you choose) and closing the phone menu.
// No network, no cookies; the choice is kept in this browser only (localStorage, when allowed).
(function () {
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function stored() {
    try {
      var t = localStorage.getItem('tb-theme');
      return t === 'light' || t === 'dark' ? t : null;
    } catch (e) {
      return null;
    }
  }
  function active() {
    return stored() || (media && media.matches ? 'dark' : 'light');
  }
  var btn = document.querySelector('.theme-toggle');
  // Screenshots have a light and a dark file; the dark one is a <source> for the system setting. A choice made with
  // the toggle wins over the system, so the media condition follows it.
  var darkSources = document.querySelectorAll('source[data-dark]');
  function paint() {
    var a = active();
    var s = stored();
    root.setAttribute('data-active-theme', a);
    if (btn) btn.setAttribute('aria-label', btn.getAttribute(a === 'dark' ? 'data-label-light' : 'data-label-dark'));
    for (var i = 0; i < darkSources.length; i++) darkSources[i].media = s ? (s === 'dark' ? 'all' : 'not all') : '(prefers-color-scheme: dark)';
  }
  if (btn) {
    btn.hidden = false;
    btn.addEventListener('click', function () {
      var next = active() === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try {
        localStorage.setItem('tb-theme', next);
      } catch (e) {}
      paint();
    });
  }
  if (media && media.addEventListener) media.addEventListener('change', paint);
  paint();

  // Phone menu (<details>): close on Escape and when clicking outside.
  var menu = document.querySelector('details.menu');
  if (menu) {
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && menu.open) {
        menu.open = false;
        menu.querySelector('summary').focus();
      }
    });
    document.addEventListener('click', function (e) {
      if (menu.open && !menu.contains(e.target)) menu.open = false;
    });
  }
})();
