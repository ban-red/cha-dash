// Applies the remembered appearance before first paint. The CSP forbids inline
// scripts, so this tiny classic script is served as a file. Keep the table in
// step with src/lib/theme.ts.
(function () {
  var defaults = {
    'instrument-dark': ['card', 'sentence'],
    'instrument-light': ['card', 'sentence'],
    oled: ['card', 'sentence'],
    night: ['card', 'sentence'],
    'high-contrast': ['card', 'sentence'],
    paper: ['ruled', 'headline'],
    neon: ['card', 'sentence'],
    'neon-tokyo': ['card', 'sentence'],
  };
  function read(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }
  var theme = read('chadash.theme');
  var id = Object.prototype.hasOwnProperty.call(defaults, theme) ? theme : 'instrument-dark';
  var size = read('chadash.text-size');
  var density = read('chadash.density');
  var root = document.documentElement;
  root.setAttribute('data-theme', id);
  root.setAttribute('data-surface', defaults[id][0]);
  root.setAttribute('data-density', density === 'compact' ? 'compact' : 'comfortable');
  root.setAttribute('data-text-size', size === 'large' || size === 'larger' ? size : 'default');
  root.setAttribute('data-briefing', defaults[id][1]);
})();
