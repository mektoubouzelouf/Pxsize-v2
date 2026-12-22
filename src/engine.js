'use strict';
/*
 * PXSize — moteur de dithering
 * ════════════════════════════════════════════════════════════════════
 * Chargé dans DEUX contextes :
 *   - le Web Worker (via importScripts) → cas nominal
 *   - le thread principal (via <script>) → fallback si le worker échoue
 * Ne référence donc AUCUNE API DOM : uniquement OffscreenCanvas, qui
 * existe dans les deux.
 *
 * Portage à l'identique de la v1. Les seules différences sont des
 * optimisations qui ne changent pas le résultat :
 *   - palette pré-convertie une fois par rendu
 *   - canvas de travail mis en cache entre les frames
 *   - contextes en willReadFrequently
 */
(function (scope) {

  // ═══════════════════════════════════════════════════════════════════
  // UTILITAIRES
  // ═══════════════════════════════════════════════════════════════════
  function getLuma(r, g, b) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  /** Pseudo-aléatoire déterministe — mêmes caractères à chaque rendu */
  function seededRand(x, y) {
    const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
    return n - Math.floor(n);
  }

  function hexToRgb(hex) {
    const v = parseInt(hex.replace('#', ''), 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  // ═══════════════════════════════════════════════════════════════════
  // PALETTE
  // ═══════════════════════════════════════════════════════════════════
  /*
   * v1 refaisait, POUR CHAQUE CELLULE : un reduce sur les poids, un
   * parcours de la palette, puis un parseInt de la chaîne hex.
   * Ici tout est préparé une seule fois par rendu.
   */
  function prepPalette(palette) {
    /*
     * L'ORDRE DE LA LISTE FAIT FOI — on ne trie pas.
     * 1re couleur = tons les plus CLAIRS, dernière = tons les plus SOMBRES.
     * (la v1 triait par luminance, ce qui ignorait purement et simplement
     * l'ordre choisi par l'utilisateur : ses couleurs atterrissaient là où
     * l'app en décidait.)
     */
    const list = palette;

    const n = list.length;
    const P = {
      n,
      r: new Uint8Array(n),
      g: new Uint8Array(n),
      b: new Uint8Array(n),
      cum: new Float64Array(n),   // poids cumulés
      hex: new Array(n),          // chaînes réutilisées telles quelles pour fillStyle
      total: 0
    };

    let acc = 0;
    for (let i = 0; i < n; i++) {
      const c = hexToRgb(list[i].color);
      P.r[i] = c[0]; P.g[i] = c[1]; P.b[i] = c[2];
      acc += list[i].weight;
      P.cum[i] = acc;
      P.hex[i] = list[i].color;
    }
    P.total = acc;
    return P;
  }

  /**
   * Index de la couleur correspondant à une luminosité [0..1].
   * brightness 1 (blanc) -> index 0 (1re couleur de la liste)
   * brightness 0 (noir)  -> dernier index
   * D'où l'inversion : la liste se lit du plus clair au plus sombre.
   * Le poids d'une couleur = la largeur de sa plage de tons (sa tolérance).
   */
  function palIndex(brightness, P) {
    const target = (1 - brightness) * P.total;
    for (let i = 0; i < P.n; i++) {
      if (P.cum[i] >= target) return i;
    }
    return P.n - 1;
  }

  // ═══════════════════════════════════════════════════════════════════
  // CANVAS DE TRAVAIL (mis en cache)
  // ═══════════════════════════════════════════════════════════════════
  /*
   * v1 créait un canvas neuf à chaque frame (trois pour Floyd-Steinberg).
   * On les garde et on ne les redimensionne que si les dimensions bougent.
   * Chaque algo repeint intégralement sa surface, donc pas besoin de clear.
   */
  const pool = Object.create(null);

  function scratch(key, w, h) {
    let s = pool[key];
    if (!s) {
      const cv = new OffscreenCanvas(w, h);
      s = pool[key] = { cv, ctx: cv.getContext('2d', { willReadFrequently: true }) };
    } else if (s.cv.width !== w || s.cv.height !== h) {
      s.cv.width = w;
      s.cv.height = h;
    }
    return s;
  }

  // ═══════════════════════════════════════════════════════════════════
  // ALGORITHMES
  // ═══════════════════════════════════════════════════════════════════

  // ─── HALFTONE ────────────────────────────────────────────────────
  function applyHalftone(data, W, H, p, P) {
    const { size, threshold, mode } = p;
    const { ctx: oc } = scratch('halftone', W, H);
    oc.fillStyle = '#fff';
    oc.fillRect(0, 0, W, H);

    const maxR = size * 0.52;
    const t = threshold / 100;
    let lastFill = null;   // évite de reparser la couleur à chaque cellule

    for (let cy = 0; cy < H; cy += size) {
      const yEnd = Math.min(cy + size, H);
      for (let cx = 0; cx < W; cx += size) {
        const xEnd = Math.min(cx + size, W);
        let sR = 0, sG = 0, sB = 0, n = 0;
        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            sR += data[i]; sG += data[i + 1]; sB += data[i + 2]; n++;
          }
        }
        const bright = getLuma(sR / n, sG / n, sB / n) / 255;

        const radius = maxR * (1 - bright);
        if (radius < 0.4) continue;

        let fill;
        if (mode === 'color') {
          fill = P.hex[palIndex(bright, P)];
        } else {
          if (bright > t + 0.1) continue;
          fill = '#000';
        }
        if (fill !== lastFill) { oc.fillStyle = fill; lastFill = fill; }

        oc.beginPath();
        oc.arc(cx + size / 2, cy + size / 2, Math.min(radius, maxR), 0, Math.PI * 2);
        oc.fill();
      }
    }

    return oc.getImageData(0, 0, W, H);
  }

  // ─── BITMAP (blocs pleins) ───────────────────────────────────────
  function applyBitmap(data, W, H, p, P) {
    const { size, threshold, mode } = p;
    const result = new Uint8ClampedArray(W * H * 4);
    const thresh = threshold * 2.55;

    for (let cy = 0; cy < H; cy += size) {
      const yEnd = Math.min(cy + size, H);
      for (let cx = 0; cx < W; cx += size) {
        const xEnd = Math.min(cx + size, W);
        let sR = 0, sG = 0, sB = 0, n = 0;
        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            sR += data[i]; sG += data[i + 1]; sB += data[i + 2]; n++;
          }
        }
        const luma = getLuma(sR / n, sG / n, sB / n);
        let nr, ng, nb;

        if (mode === 'color') {
          const k = palIndex(luma / 255, P);
          nr = P.r[k]; ng = P.g[k]; nb = P.b[k];
        } else {
          nr = ng = nb = luma < thresh ? 0 : 255;
        }

        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            result[i] = nr; result[i + 1] = ng; result[i + 2] = nb; result[i + 3] = 255;
          }
        }
      }
    }
    return new ImageData(result, W, H);
  }

  // ─── FLOYD-STEINBERG ─────────────────────────────────────────────
  function applyFloydSteinberg(data, W, H, p, P) {
    const { size, threshold, mode, ditherFactor } = p;
    const factor = ditherFactor / 100;
    const thresh = threshold * 2.55;

    // Downscale par `size` pour l'effet de pixelisation
    const dW = Math.max(1, Math.round(W / size));
    const dH = Math.max(1, Math.round(H / size));

    const tmp = scratch('fs-tmp', W, H);
    tmp.ctx.putImageData(new ImageData(data, W, H), 0, 0);

    const small = scratch('fs-small', dW, dH);
    // drawImage composite : il faut nettoyer, sinon une source à trous
    // laisserait apparaître la frame précédente (le canvas est réutilisé)
    small.ctx.clearRect(0, 0, dW, dH);
    small.ctx.drawImage(tmp.cv, 0, 0, dW, dH);

    const sd = small.ctx.getImageData(0, 0, dW, dH);
    const buf = new Float32Array(sd.data);
    const res = new Uint8ClampedArray(dW * dH * 4);

    for (let y = 0; y < dH; y++) {
      for (let x = 0; x < dW; x++) {
        const i = (y * dW + x) * 4;
        const oR = Math.max(0, Math.min(255, buf[i]));
        const oG = Math.max(0, Math.min(255, buf[i + 1]));
        const oB = Math.max(0, Math.min(255, buf[i + 2]));
        const luma = getLuma(oR, oG, oB);
        let nR, nG, nB;

        if (mode === 'color') {
          const k = palIndex(luma / 255, P);
          nR = P.r[k]; nG = P.g[k]; nB = P.b[k];
        } else {
          nR = nG = nB = luma < thresh ? 0 : 255;
        }

        res[i] = nR; res[i + 1] = nG; res[i + 2] = nB; res[i + 3] = 255;

        // Diffusion de l'erreur, pondérée par ditherFactor
        const eR = (oR - nR) * factor, eG = (oG - nG) * factor, eB = (oB - nB) * factor;
        const spread = (dx, dy, w) => {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= dW || ny < 0 || ny >= dH) return;
          const j = (ny * dW + nx) * 4;
          buf[j] += eR * w; buf[j + 1] += eG * w; buf[j + 2] += eB * w;
        };
        spread(1, 0, 7 / 16);
        spread(-1, 1, 3 / 16);
        spread(0, 1, 5 / 16);
        spread(1, 1, 1 / 16);
      }
    }

    // Upscale nearest-neighbor pour garder des pixels nets
    small.ctx.putImageData(new ImageData(res, dW, dH), 0, 0);
    const out = scratch('fs-out', W, H);
    out.ctx.imageSmoothingEnabled = false;
    out.ctx.clearRect(0, 0, W, H);
    out.ctx.drawImage(small.cv, 0, 0, W, H);
    return out.ctx.getImageData(0, 0, W, H);
  }

  // ─── BAYER (ordonné, cellule par cellule) ────────────────────────
  const BAYER = {
    bayer2: { n: 2, m: [[0, 2], [3, 1]] },
    bayer4: { n: 4, m: [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]] },
    bayer8: {
      n: 8, m: [
        [0, 32, 8, 40, 2, 34, 10, 42], [48, 16, 56, 24, 50, 18, 58, 26],
        [12, 44, 4, 36, 14, 46, 6, 38], [60, 28, 52, 20, 62, 30, 54, 22],
        [3, 35, 11, 43, 1, 33, 9, 41], [51, 19, 59, 27, 49, 17, 57, 25],
        [15, 47, 7, 39, 13, 45, 5, 37], [63, 31, 55, 23, 61, 29, 53, 21]
      ]
    }
  };

  function applyBayer(data, W, H, p, P, key) {
    const { threshold, mode, ditherFactor, size } = p;
    const { n, m } = BAYER[key];
    const thresh = threshold / 100;
    const df = ditherFactor / 100;
    const result = new Uint8ClampedArray(W * H * 4);
    const maxVal = n * n;

    for (let cy = 0; cy < H; cy += size) {
      const yEnd = Math.min(cy + size, H);
      const mRow = m[Math.floor(cy / size) % n];
      for (let cx = 0; cx < W; cx += size) {
        const xEnd = Math.min(cx + size, W);

        // Luminosité moyenne de la cellule
        let sR = 0, sG = 0, sB = 0, count = 0;
        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            sR += data[i]; sG += data[i + 1]; sB += data[i + 2]; count++;
          }
        }
        const luma = getLuma(sR / count, sG / count, sB / count) / 255;

        // Seuil Bayer pour cette position de cellule
        const bv = (mRow[Math.floor(cx / size) % n] + 0.5) / maxVal;

        let nR, nG, nB;
        if (mode === 'color') {
          const adj = Math.max(0, Math.min(1, luma + (bv - 0.5) * df));
          const k = palIndex(adj, P);
          nR = P.r[k]; nG = P.g[k]; nB = P.b[k];
        } else {
          nR = nG = nB = (luma + (bv - 0.5) * (1 - thresh * 0.6)) > 0.5 ? 255 : 0;
        }

        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            result[i] = nR; result[i + 1] = nG; result[i + 2] = nB; result[i + 3] = 255;
          }
        }
      }
    }
    return new ImageData(result, W, H);
  }

  // ─── CARACTÈRES (chiffres aléatoires) ────────────────────────────
  /* Seul `digits` subsiste : Character + et Character × ont été retirés. */
  function getChar(cx, cy) {
    return String(Math.floor(seededRand(cx, cy) * 10));
  }

  function applyCharRenderer(data, W, H, p, P) {
    const { size, threshold, mode } = p;
    const { ctx: oc } = scratch('chars', W, H);
    oc.fillStyle = mode === 'color' ? '#000' : '#fff';
    oc.fillRect(0, 0, W, H);
    oc.textAlign = 'center';
    oc.textBaseline = 'middle';

    const minFontSize = 3;
    const t = threshold / 100;

    /* Affecter ctx.font reparse une chaîne de fonte, et ctx.fillStyle
       reparse une couleur : v1 le faisait pour CHAQUE cellule. On ne
       réaffecte que sur changement réel — résultat rigoureusement
       identique, mais les aplats ne paient plus le parsing. */
    let lastFont = null;
    let lastFill = null;

    for (let cy = 0; cy < H; cy += size) {
      const yEnd = Math.min(cy + size, H);
      for (let cx = 0; cx < W; cx += size) {
        const xEnd = Math.min(cx + size, W);
        let sR = 0, sG = 0, sB = 0, n = 0;
        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            sR += data[i]; sG += data[i + 1]; sB += data[i + 2]; n++;
          }
        }
        const bright = getLuma(sR / n, sG / n, sB / n) / 255;
        const dark = 1 - bright;

        let fill;
        if (mode === 'color') {
          if (dark < 0.04) continue;
          fill = P.hex[palIndex(bright, P)];
        } else {
          if (bright > t * 1.5) continue;
          fill = '#000';
        }
        if (fill !== lastFill) { oc.fillStyle = fill; lastFill = fill; }

        const font = `bold ${Math.max(minFontSize, size * dark * 1.1)}px monospace`;
        if (font !== lastFont) { oc.font = font; lastFont = font; }

        oc.fillText(getChar(cx, cy), cx + size / 2, cy + size / 2);
      }
    }
    return oc.getImageData(0, 0, W, H);
  }

  // ─── LINE WARP ───────────────────────────────────────────────────
  /*
   * Lignes de balayage déplacées perpendiculairement par la luminosité.
   * Le slider DISTORTION pilote l'amplitude — et à travers elle tout le
   * caractère du rendu :
   *
   *   amplitude faible  -> le déplacement reste sous l'espacement, les
   *                        lignes ne se croisent pas : ondulation sage.
   *   amplitude forte   -> jusqu'à 7 espacements, les lignes se croisent,
   *                        se tassent et se brisent en grain (contour /
   *                        flow-line dithering).
   *
   * L'épaisseur et le pas d'échantillonnage suivent la même commande : un
   * trait fin et un pas plus large sont indispensables pour que le grain
   * reste lisible en forte distorsion, alors qu'un trait épais et un
   * échantillonnage au pixel donnent la courbe la plus nette en faible.
   * C'est ce qui permet à UN seul slider de rester bon sur toute sa course.
   */
  function applyLines(data, W, H, p, P) {
    const { size, mode, distortion, linesDir } = p;
    const { ctx: oc } = scratch('lines', W, H);
    oc.fillStyle = '#000';
    oc.fillRect(0, 0, W, H);

    const spacing = Math.max(2, size);
    const d = distortion / 100;

    /* distortion 0 reproduit EXACTEMENT le Line Warp historique
       (amplitude 0.92 espacement, trait 0.32, échantillonnage au pixel) :
       le bas du slider reste donc utile au lieu d'effacer l'image. */
    const amp = spacing * (0.92 + d * 6);

    // Épais et net en faible distorsion -> fin et graineux en forte
    oc.lineWidth = Math.max(0.7, spacing * (0.32 - 0.18 * d));
    oc.lineJoin = 'round';
    oc.lineCap = 'round';

    const horizontal = linesDir !== 'v';
    const limit = horizontal ? H : W;
    const scan = horizontal ? W : H;

    /* Pas d'échantillonnage. ⚠️ Au pixel près, le grain naturel d'une photo
       se traduit en déplacement erratique et le rendu vire au bruit uniforme
       dès que l'amplitude monte : la forme devient illisible. Le pas ne
       s'ouvre donc qu'avec la distorsion — en faible, on reste au pixel. */
    const st = Math.max(1, Math.round((spacing / 3) * d));

    /* Déplacement CENTRÉ : le gris moyen ne bouge pas, le clair part d'un
       côté et le sombre de l'autre. Il porte dans les deux sens, donc des
       lignes hors cadre peuvent y entrer par l'un ou l'autre bord — d'où la
       boucle prolongée de `amp` de chaque côté, sans quoi une bande vide
       apparaît sur un bord. */
    for (let base = spacing / 2 - amp; base < limit + amp + spacing; base += spacing) {
      if (mode === 'bw') {
        oc.beginPath();
        oc.strokeStyle = '#fff';
        for (let s = 0; s <= scan - 1; s += st) {
          const q = Math.min(s, scan - 1);
          const px = horizontal ? q : Math.min(Math.floor(base), W - 1);
          const py = horizontal ? Math.min(Math.floor(base), H - 1) : q;
          const i = (py * W + px) * 4;
          const brightness = getLuma(data[i], data[i + 1], data[i + 2]) / 255;
          const disp = (brightness - 0.5) * amp;

          const cx = horizontal ? q : base - disp;
          const cy = horizontal ? base - disp : q;
          s === 0 ? oc.moveTo(cx, cy) : oc.lineTo(cx, cy);
        }
        oc.stroke();
      } else {
        let curColor = null;
        for (let s = 0; s <= scan; s += st) {
          const q = Math.min(s, scan - 1);
          const px = horizontal ? Math.min(q, W - 1) : Math.min(Math.floor(base), W - 1);
          const py = horizontal ? Math.min(Math.floor(base), H - 1) : Math.min(q, H - 1);
          const i = (py * W + px) * 4;
          const brightness = getLuma(data[i], data[i + 1], data[i + 2]) / 255;
          const newColor = brightness < 0.04 ? null : P.hex[palIndex(brightness, P)];
          const disp = (brightness - 0.5) * amp;

          const cx = horizontal ? q : base - disp;
          const cy = horizontal ? base - disp : q;

          if (newColor !== curColor || s + st > scan) {
            if (curColor !== null) oc.stroke();
            curColor = newColor;
            if (curColor !== null) { oc.beginPath(); oc.strokeStyle = curColor; oc.moveTo(cx, cy); }
          } else if (curColor !== null) {
            oc.lineTo(cx, cy);
          }
        }
      }
    }

    return oc.getImageData(0, 0, W, H);
  }

  // ─── BRODERIE (point de croix) ───────────────────────────────────
  /*
   * Une cellule = un point de croix. Le moteur ne rend QUE les fils, sur fond
   * transparent : la toile et la photo de fond sont composées par render.js.
   *
   *   B&W   → un seul fil, posé là où l'image est sombre (seuil)
   *   Color → couleurs de la photo réduites à N fils, ou la palette
   *
   * Les pixels transparents de la source ne sont jamais brodés.
   */
  function shade(rgb, k) {
    const f = v => Math.round(k < 0 ? v * (1 + k) : v + (255 - v) * k);
    return `rgb(${f(rgb[0])},${f(rgb[1])},${f(rgb[2])})`;
  }

  /**
   * Un point de croix en fil retors, pré-dessiné en 3× puis réduit par
   * drawImage. `relief` 0 = aplat net (broderie « bitmap »), 1 = fil gonflé
   * avec ombre, torsion, grain et fibres qui dépassent.
   */
  function stitchSprite(rgb, c, thick, relief, variant, filled) {
    const S = 3;                                   // suréchantillonnage
    const pad = Math.ceil(c * 0.35);
    const side = (c + pad * 2) * S;
    const cv = new OffscreenCanvas(side, side);
    const x = cv.getContext('2d', { willReadFrequently: true });
    let seed = 0;
    const rnd = () => seededRand(variant + 1, ++seed);
    const jit = k => (rnd() - 0.5) * c * S * k;

    const lo = (pad + c * 0.1) * S, hi = (pad + c * 0.9) * S;
    const w = c * S * (0.18 + 0.36 * thick);
    const tone = (rnd() - 0.5) * 0.14 * relief;    // bain de teinture irrégulier

    const strand = (ax, ay, bx, by, k) => {
      const len = Math.hypot(bx - ax, by - ay);
      const ux = (bx - ax) / len, uy = (by - ay) / len;
      const nx = -uy, ny = ux;
      const mx = (ax + bx) / 2, my = (ay + by) / 2;
      const half = w / 2;
      // Fuseau : ventre au milieu, bouts resserrés là où le fil plonge
      const body = () => {
        const end = half * (1 - 0.3 * relief), belly = half * (1 + 0.45 * relief);
        x.beginPath();
        x.moveTo(ax + nx * end, ay + ny * end);
        x.quadraticCurveTo(mx + nx * belly, my + ny * belly, bx + nx * end, by + ny * end);
        x.quadraticCurveTo(bx + ux * end * 1.6, by + uy * end * 1.6, bx - nx * end, by - ny * end);
        x.quadraticCurveTo(mx - nx * belly, my - ny * belly, ax - nx * end, ay - ny * end);
        x.quadraticCurveTo(ax - ux * end * 1.6, ay - uy * end * 1.6, ax + nx * end, ay + ny * end);
        x.closePath();
      };

      x.save();
      x.shadowColor = `rgba(0,0,0,${0.5 * relief})`;
      x.shadowBlur = w * 0.35;
      x.shadowOffsetX = w * 0.12;
      x.shadowOffsetY = w * 0.28;
      x.fillStyle = shade(rgb, k + tone - 0.18 * relief);
      body(); x.fill();
      x.restore();

      x.save();
      body(); x.clip();
      x.lineCap = 'round';
      // Volume cylindrique : passes de plus en plus fines et claires, vers la lumière
      const light = ny * -1 + nx * -1 > 0 ? 1 : -1;
      for (const [width, off, l] of [[0.72, 0.08, -0.04], [0.45, 0.15, 0.08], [0.16, 0.2, 0.22]]) {
        x.strokeStyle = shade(rgb, k + tone + l * relief);
        x.lineWidth = w * width;
        x.beginPath();
        x.moveTo(ax + nx * w * off * light, ay + ny * w * off * light);
        x.lineTo(bx + nx * w * off * light, by + ny * w * off * light);
        x.stroke();
      }
      // Torsion : sillons en S le long du fil
      const pitch = w * 0.42;
      for (let d = rnd() * pitch; d < len; d += pitch) {
        const px = ax + ux * d, py = ay + uy * d;
        const groove = (dx, style, width) => {
          x.strokeStyle = style; x.lineWidth = width;
          x.beginPath();
          x.moveTo(px + dx * ux - nx * half * 1.3 - ux * half * 0.7, py + dx * uy - ny * half * 1.3 - uy * half * 0.7);
          x.quadraticCurveTo(px + dx * ux, py + dx * uy,
            px + dx * ux + nx * half * 1.3 + ux * half * 0.7, py + dx * uy + ny * half * 1.3 + uy * half * 0.7);
          x.stroke();
        };
        groove(0, `rgba(0,0,0,${0.34 * relief})`, w * 0.09);
        groove(w * 0.13, `rgba(255,255,255,${0.2 * relief})`, w * 0.06);
      }
      x.restore();
    };

    if (filled) {   // bourrage : quatre brins sous la croix, plus aucun jour
      const m = (lo + hi) / 2;
      strand(lo, m, m, lo, -0.2); strand(m, hi, hi, m, -0.2);
      strand(lo, m, m, hi, -0.24); strand(m, lo, hi, m, -0.24);
    }
    strand(lo + jit(0.1), lo + jit(0.1), hi + jit(0.1), hi + jit(0.1), -0.12);   // dessous
    strand(lo + jit(0.1), hi + jit(0.1), hi + jit(0.1), lo + jit(0.1), 0);       // dessus

    // Grain mat de la laine
    const img = x.getImageData(0, 0, side, side);
    const d = img.data;
    for (let i = 0, n = 0; i < d.length; i += 4, n++) {
      if (!d[i + 3]) continue;
      const g = (seededRand(n % side, (n / side | 0) + variant * 31) - 0.5) * 38 * relief;
      d[i] += g; d[i + 1] += g; d[i + 2] += g;
    }
    x.putImageData(img, 0, 0);

    // Fibres qui s'échappent
    x.lineWidth = Math.max(1, c * S * 0.014);
    x.lineCap = 'round';
    for (let f = 0; f < Math.round(9 * relief); f++) {
      const t = 0.1 + rnd() * 0.8;
      const px = lo + (hi - lo) * t, py = f % 2 ? px : hi - (hi - lo) * t;
      const a = rnd() * Math.PI * 2, r = w * (0.5 + rnd() * 0.45);
      x.strokeStyle = shade(rgb, 0.1);
      x.globalAlpha = 0.55;
      x.beginPath();
      x.moveTo(px, py);
      x.quadraticCurveTo(px + Math.cos(a) * r * 0.7, py + Math.sin(a) * r * 0.7,
        px + Math.cos(a + 0.7) * r, py + Math.sin(a + 0.7) * r);
      x.stroke();
    }
    return { cv, pad, size: c + pad * 2 };
  }

  /**
   * Une maille jersey (point de jersey / « V »), pré-dessinée en 3×.
   * Deux jambes de fil retors qui se rejoignent en bas ; la pointe du V
   * recouvre le haut de la maille du dessous. Le creux entre les jambes est
   * rempli d'une teinte sombre (la maille d'en dessous), donc aucun jour.
   */
  function knitSprite(rgb, cw, ch, thick, relief, variant) {
    const S = 3;
    const pad = Math.ceil(cw * 0.3);
    const w = cw + pad * 2, h = ch + pad * 2;
    const cv = new OffscreenCanvas(w * S, h * S);
    const x = cv.getContext('2d', { willReadFrequently: true });
    let seed = 0;
    const rnd = () => seededRand(variant + 11, ++seed);
    const CW = cw * S, CH = ch * S, ox = pad * S, oy = pad * S;
    const legW = CW * (0.4 + 0.16 * thick);
    const tone = (rnd() - 0.5) * 0.12 * relief;
    const jit = k => (rnd() - 0.5) * CW * k;
    x.lineCap = 'round';

    const line = (ax, ay, bx, by) => { x.beginPath(); x.moveTo(ax, ay); x.lineTo(bx, by); x.stroke(); };

    // Creux : la maille du dessous, dans l'ombre
    x.strokeStyle = shade(rgb, -(0.25 + 0.3 * relief));
    x.lineWidth = legW * 0.95;
    line(ox + CW * 0.5, oy + CH * 0.0, ox + CW * 0.5, oy + CH * 0.95);

    const leg = (tx, ty, bx, by, k) => {
      const dx = bx - tx, dy = by - ty, len = Math.hypot(dx, dy);
      const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;   // n pointe à gauche : lumière en haut à gauche

      x.save();
      x.shadowColor = `rgba(0,0,0,${0.55 * relief})`;
      x.shadowBlur = legW * 0.3;
      x.shadowOffsetY = legW * 0.12;
      x.strokeStyle = shade(rgb, k + tone - (0.2 + 0.12 * relief));
      x.lineWidth = legW;
      line(tx, ty, bx, by);
      x.restore();

      for (const [wd, off, l] of [[0.84, 0, -0.02], [0.52, 0.1, 0.1], [0.2, 0.17, 0.26]]) {
        x.strokeStyle = shade(rgb, k + tone + l * relief);
        x.lineWidth = legW * wd;
        const sx = nx * legW * off, sy = ny * legW * off;
        line(tx + sx, ty + sy, bx + sx, by + sy);
      }

      // Torsion du fil : sillons obliques le long de la jambe
      const pitch = legW * 0.55;
      for (let d = rnd() * pitch; d < len; d += pitch) {
        const px = tx + ux * d, py = ty + uy * d;
        const g = (off, style, width) => {
          x.strokeStyle = style; x.lineWidth = width;
          line(px + off * ux - nx * legW * 0.32 - ux * legW * 0.12, py + off * uy - ny * legW * 0.32 - uy * legW * 0.12,
               px + off * ux + nx * legW * 0.32 + ux * legW * 0.12, py + off * uy + ny * legW * 0.32 + uy * legW * 0.12);
        };
        g(0, `rgba(0,0,0,${0.3 * relief})`, legW * 0.08);
        g(legW * 0.12, `rgba(255,255,255,${0.16 * relief})`, legW * 0.05);
      }
    };

    leg(ox + CW * 0.2 + jit(0.03), oy + CH * 0.0 + jit(0.03), ox + CW * 0.5 + jit(0.03), oy + CH * 1.0, 0);
    leg(ox + CW * 0.8 + jit(0.03), oy + CH * 0.0 + jit(0.03), ox + CW * 0.5 + jit(0.03), oy + CH * 1.0, -0.05);

    // Grain mat de la laine
    const img = x.getImageData(0, 0, cv.width, cv.height);
    const d = img.data, side = cv.width;
    for (let i = 0, n = 0; i < d.length; i += 4, n++) {
      if (!d[i + 3]) continue;
      const g = (seededRand(n % side, (n / side | 0) + variant * 31) - 0.5) * 36 * relief;
      d[i] += g; d[i + 1] += g; d[i + 2] += g;
    }
    x.putImageData(img, 0, 0);
    return { cv, pad, w, h };
  }

  /** k-moyennes déterministe : ramène les couleurs à un nombre de fils */
  function quantize(cells, k) {
    const step = Math.max(1, Math.ceil(cells.length / 6000));
    const sample = cells.filter((_, i) => i % step === 0);
    const dist = (a, b) => {
      const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
      return 2 * dr * dr + 4 * dg * dg + 3 * db * db;
    };
    const nearest = (col, list) => {
      let best = 0, bd = Infinity;
      for (let i = 0; i < list.length; i++) {
        const d = dist(col, list[i]);
        if (d < bd) { bd = d; best = i; }
      }
      return best;
    };

    // Graines les plus éloignées : les petites touches de couleur survivent
    const centers = [sample[0].rgb.slice()];
    const far = sample.map(s => dist(s.rgb, centers[0]));
    while (centers.length < k) {
      let bi = 0;
      for (let i = 1; i < far.length; i++) if (far[i] > far[bi]) bi = i;
      if (far[bi] === 0) break;
      const c = sample[bi].rgb.slice();
      centers.push(c);
      for (let i = 0; i < far.length; i++) far[i] = Math.min(far[i], dist(sample[i].rgb, c));
    }

    for (let it = 0; it < 6; it++) {
      const sum = centers.map(() => [0, 0, 0, 0]);
      for (const s of sample) {
        const t = sum[nearest(s.rgb, centers)];
        t[0] += s.rgb[0]; t[1] += s.rgb[1]; t[2] += s.rgb[2]; t[3]++;
      }
      sum.forEach((t, i) => { if (t[3]) centers[i] = [t[0] / t[3], t[1] / t[3], t[2] / t[3]].map(Math.round); });
    }
    for (const cell of cells) cell.rgb = centers[nearest(cell.rgb, centers)];
  }

  function applyYarn(data, W, H, p, P, knit) {
    const { threshold, mode, stitch } = p;
    const c = Math.max(4, p.size);
    const ch = knit ? Math.max(3, Math.round(c * 0.8)) : c;   // une maille est plus large que haute
    const thresh = threshold * 2.55;
    const mono = mode !== 'color';
    const { ctx: oc } = scratch('stitch', W, H);
    oc.clearRect(0, 0, W, H);

    /* Fond uni à détourer (Color) : couleur médiane du pourtour, seulement si
       le pourtour est majoritairement opaque (sinon l'image est déjà détourée) */
    let key = null;
    const tol = stitch.removeBg * 2.2;
    if (!mono && tol > 0) {
      const edge = [[], [], []];
      let total = 0;
      const add = (x, y) => {
        const i = (y * W + x) * 4;
        total++;
        if (data[i + 3] < 128) return;
        edge[0].push(data[i]); edge[1].push(data[i + 1]); edge[2].push(data[i + 2]);
      };
      for (let x = 0; x < W; x++) { add(x, 0); add(x, H - 1); }
      for (let y = 0; y < H; y++) { add(0, y); add(W - 1, y); }
      if (edge[0].length > total / 2) key = edge.map(v => v.sort((a, b) => a - b)[v.length >> 1]);
    }

    const kept = [];
    for (let cy = 0; cy < H; cy += ch) {
      const yEnd = Math.min(cy + ch, H);
      for (let cx = 0; cx < W; cx += c) {
        const xEnd = Math.min(cx + c, W);
        let n = 0, total = 0, top = null;
        const bins = new Map();
        for (let py = cy; py < yEnd; py++) {
          for (let px = cx; px < xEnd; px++) {
            const i = (py * W + px) * 4;
            const r = data[i], g = data[i + 1], b = data[i + 2];
            total++;
            if (data[i + 3] < 128) continue;
            if (mono ? getLuma(r, g, b) >= thresh
                     : key && Math.hypot(r - key[0], g - key[1], b - key[2]) <= tol) continue;
            n++;
            if (mono) continue;
            const id = (r >> 5 << 6) | (g >> 5 << 3) | (b >> 5);
            let bin = bins.get(id);
            if (!bin) bins.set(id, bin = [0, 0, 0, 0]);
            bin[0] += r; bin[1] += g; bin[2] += b; bin[3]++;
            if (!top || bin[3] > top[3]) top = bin;
          }
        }
        // Part de motif dans la cellule : les traits fins sont conservés
        if (n / total < (mono ? 0.3 : 0.4)) continue;
        kept.push({ cx, cy, rgb: mono ? hexToRgb(stitch.thread)
          : [0, 1, 2].map(k => Math.round(top[k] / top[3])) });
      }
    }

    if (!mono && kept.length) {
      if (stitch.photoColors) quantize(kept, stitch.threads);
      else for (const s of kept) s.rgb = hexToRgb(P.hex[palIndex(getLuma(...s.rgb) / 255, P)]);
    }

    const sprites = new Map();
    const thick = stitch.thickness / 100;
    const relief = stitch.relief / 100;
    if (!knit) {
      for (const s of kept) {
        const v = Math.floor(seededRand(s.cx, s.cy) * 6);
        const id = `${s.rgb}/${v}`;
        let sp = sprites.get(id);
        if (!sp) sprites.set(id, sp = stitchSprite(s.rgb, c, thick, relief, v, stitch.filled));
        oc.drawImage(sp.cv, s.cx - sp.pad, s.cy - sp.pad, sp.size, sp.size);
      }
      return oc.getImageData(0, 0, W, H);
    }

    /* Tricot : toute la grille est tricotée (fond jacquard) ou seulement le
       motif. On pose les rangs du bas vers le haut : la pointe de chaque V
       recouvre le haut de la maille du dessous. */
    const bg = stitch.bg ? hexToRgb(stitch.bg) : null;
    const byCell = new Map(kept.map(s => [s.cx + ',' + s.cy, s]));
    const rows = Math.ceil(H / ch), cols = Math.ceil(W / c);
    const cellRgb = (cx, cy) => { const s = byCell.get(cx + ',' + cy); return s ? s.rgb : bg; };

    /* Sous-couche sombre sous les cellules, donc aucun jour entre les mailles.
       Sans fond tricoté, seules les cellules intérieures du motif en reçoivent :
       la silhouette reste nette. */
    {
      let last = null;
      for (let r = 0; r < rows; r++) {
        for (let q = 0; q < cols; q++) {
          const cx = q * c, cy = r * ch;
          if (!bg && !(byCell.has(cx + ',' + cy) && byCell.has((cx - c) + ',' + cy) && byCell.has((cx + c) + ',' + cy))) continue;
          const rgb = cellRgb(cx, cy);
          const fill = shade(rgb, -0.45);
          if (fill !== last) { oc.fillStyle = fill; last = fill; }
          oc.fillRect(q * c, r * ch, c, ch);
        }
      }
    }

    for (let r = rows - 1; r >= 0; r--) {
      const cy = r * ch;
      for (let q = 0; q < cols; q++) {
        const cx = q * c;
        const rgb = cellRgb(cx, cy);
        if (!rgb) continue;
        const v = Math.floor(seededRand(cx, cy) * 6);
        const id = `${rgb}/${v}`;
        let sp = sprites.get(id);
        if (!sp) sprites.set(id, sp = knitSprite(rgb, c, ch, thick, relief, v));
        oc.drawImage(sp.cv, cx - sp.pad, cy - sp.pad, sp.w, sp.h);
      }
    }
    return oc.getImageData(0, 0, W, H);
  }

  // ═══════════════════════════════════════════════════════════════════
  // DISPATCH
  // ═══════════════════════════════════════════════════════════════════
  /**
   * @param {Uint8ClampedArray} data  RGBA de la source redimensionnée
   * @param {number} W @param {number} H
   * @param {object} p  { algorithm, mode, size, threshold, ditherFactor, linesDir, palette }
   * @returns {ImageData}
   */
  function render(data, W, H, p) {
    const P = p.mode === 'color' ? prepPalette(p.palette) : null;

    /*
     * ALPHA — traité ici, donc valable pour les 10 algorithmes sans toucher
     * à aucun d'eux (aucun risque qu'ils divergent).
     *
     * Deux temps :
     *  1. avant  : les pixels quasi transparents sont BLANCHIS. Sans ça ils
     *     valent (0,0,0,0), donc du noir pour le calcul de luminance, et les
     *     cellules de bord se chargent d'un halo sombre parasite. Blanc = clair
     *     = « rien à dessiner » dans la plupart des algos, c'est le neutre.
     *  2. après  : le canal alpha d'origine est réappliqué tel quel, donc les
     *     bords adoucis de la source le restent.
     *
     * Alpha désactivé → rien de tout ça ne s'exécute, sortie inchangée.
     */
    let mask = null;
    // La broderie gère elle-même la transparence (les fils débordent du masque)
    if (p.alpha && p.algorithm !== 'stitch' && p.algorithm !== 'knit') {
      mask = new Uint8ClampedArray(W * H);
      let hasTransparency = false;
      for (let i = 0, j = 0; j < mask.length; i += 4, j++) {
        const a = data[i + 3];
        mask[j] = a;
        if (a < 250) hasTransparency = true;
        if (a < 128) {
          data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255;
        }
      }
      // Source opaque : inutile de masquer, on évite un parcours complet
      if (!hasTransparency) mask = null;
    }

    const out = dispatch(data, W, H, p, P);

    if (mask) {
      const d = out.data;
      for (let i = 3, j = 0; j < mask.length; i += 4, j++) d[i] = mask[j];
    }
    return out;
  }

  function dispatch(data, W, H, p, P) {
    switch (p.algorithm) {
      case 'halftone': return applyHalftone(data, W, H, p, P);
      case 'bitmap':   return applyBitmap(data, W, H, p, P);
      case 'floyd':    return applyFloydSteinberg(data, W, H, p, P);
      case 'bayer2':   return applyBayer(data, W, H, p, P, 'bayer2');
      case 'bayer4':   return applyBayer(data, W, H, p, P, 'bayer4');
      case 'bayer8':   return applyBayer(data, W, H, p, P, 'bayer8');
      case 'digits':   return applyCharRenderer(data, W, H, p, P);
      case 'lines':    return applyLines(data, W, H, p, P);
      case 'stitch':   return applyYarn(data, W, H, p, P, false);
      case 'knit':     return applyYarn(data, W, H, p, P, true);
      default:         return new ImageData(data, W, H);
    }
  }

  scope.PXEngine = { render, getLuma, hexToRgb, seededRand };

})(typeof self !== 'undefined' ? self : this);
