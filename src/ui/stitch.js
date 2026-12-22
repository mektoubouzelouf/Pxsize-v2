'use strict';
window.PX = window.PX || {};

/* Réglages de la broderie (algorithme Cross Stitch) */
PX.stitchUI = (function () {

  const state = PX.state;
  const dom = PX.dom;
  const el = id => document.getElementById(id);
  let previousSize = null;

  /** Met à jour la visibilité ; renvoie true si le groupe vient d'apparaître */
  function update() {
    const group = el('stitch-group');
    const was = !group.hidden;
    const knit = state.algorithm === 'knit';
    const on = state.algorithm === 'stitch' || knit;
    group.hidden = !on;
    el('st-thread-row').hidden = state.mode !== 'bw' || knit;
    el('kn-opts').hidden = !knit;
    el('kn-thread-wrap').hidden = state.mode !== 'bw';
    el('st-filled-row').hidden = knit;
    el('st-color-opts').hidden = state.mode !== 'color';
    el('st-threads-row').hidden = !state.stitch.photoColors;
    if (on) dom.alphaRow.hidden = true;   // la broderie sort toujours en PNG transparent
    dom.previewCanvas.classList.toggle('alpha-on', on || state.alpha);
    return on && !was;
  }

  function setSize(v) {
    state.size = v;
    dom.sizeSlider.value = v;
    dom.sizeVal.textContent = v;
  }

  /* La taille par défaut (31) est trop grosse pour des points de croix : on
     vise ~110 points en largeur, et on rend l'ancienne valeur en sortant. */
  const DIVISOR = { stitch: 75, knit: 100 };   // nombre de mailles visé sur le grand côté

  function adaptSize(next) {
    const cur = state.algorithm;
    if (DIVISOR[next] && next !== cur) {
      if (!DIVISOR[cur]) previousSize = state.size;
      const long = state.hasContent ? Math.max(...Object.values(PX.render.getSourceDims())) : 3000;
      setSize(Math.max(6, Math.min(60, Math.round(Math.max(3000, long) / DIVISOR[next]))));
    } else if (!DIVISOR[next] && DIVISOR[cur] && previousSize !== null) {
      setSize(previousSize);
    }
  }

  function init() {
    const s = state.stitch;
    const changed = () => { update(); PX.render.trigger(); };

    const color = (id, key) => el(id).addEventListener('input', e => { s[key] = e.target.value; changed(); });
    color('st-thread', 'thread');
    el('kn-thread').addEventListener('input', e => { state.knit.thread = e.target.value; PX.render.trigger(); });
    el('kn-bg').addEventListener('input', e => { state.knit.bg = e.target.value; PX.render.trigger(); });
    el('kn-bgon').addEventListener('change', e => { state.knit.bgOn = e.target.checked; PX.render.trigger(); });
    const slider = (id, key) => el(id).addEventListener('input', e => {
      s[key] = parseInt(e.target.value, 10);
      el(id + '-val').textContent = s[key];
      changed();
    });
    slider('st-thickness', 'thickness');
    slider('st-relief', 'relief');
    slider('st-threads', 'threads');
    slider('st-removebg', 'removeBg');
    el('st-filled').addEventListener('change', e => { s.filled = e.target.checked; changed(); });

    el('st-photo-colors').addEventListener('change', e => {
      s.photoColors = e.target.checked;
      PX.controls.updateVisibility();   // affiche ou masque la palette
      PX.render.trigger();
    });
  }

  return { init, update, adaptSize };

})();
