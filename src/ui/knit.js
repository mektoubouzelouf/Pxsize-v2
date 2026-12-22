'use strict';
window.PX = window.PX || {};

/* Réglages du tricot (algorithme Knit) — indépendants de la broderie */
PX.knitUI = (function () {

  const state = PX.state;
  const el = id => document.getElementById(id);

  /** Met à jour la visibilité ; renvoie true si le groupe vient d'apparaître */
  function update() {
    const group = el('knit-group');
    const was = !group.hidden;
    const on = state.algorithm === 'knit';
    group.hidden = !on;
    el('kn-thread-wrap').hidden = state.mode !== 'bw';
    el('kn-color-opts').hidden = state.mode !== 'color';
    el('kn-threads-row').hidden = !state.knit.photoColors;
    return on && !was;
  }

  function init() {
    const k = state.knit;
    const color = (id, key) => el(id).addEventListener('input', e => { k[key] = e.target.value; PX.render.trigger(); });
    color('kn-thread', 'thread');
    color('kn-bg', 'bg');
    el('kn-bgon').addEventListener('change', e => { k.bgOn = e.target.checked; PX.render.trigger(); });

    const slider = (id, key) => el(id).addEventListener('input', e => {
      k[key] = parseInt(e.target.value, 10);
      el(id + '-val').textContent = k[key];
      PX.render.trigger();
    });
    slider('kn-relief', 'relief');
    slider('kn-threads', 'threads');
    slider('kn-removebg', 'removeBg');

    el('kn-photo-colors').addEventListener('change', e => {
      k.photoColors = e.target.checked;
      PX.controls.updateVisibility();   // affiche ou masque la palette
      PX.render.trigger();
    });
  }

  return { init, update };

})();
