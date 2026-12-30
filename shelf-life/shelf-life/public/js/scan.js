/*
 * scan.js: photo -> product name + expiry date, entirely in the browser (Tesseract.js).
 *
 * Why it's more than "run OCR once":
 *  - Curved bottles/tubes and glossy foil give uneven light. A plain threshold wipes out half the text,
 *    so we use a local (adaptive) threshold that adjusts per neighbourhood.
 *  - Dates are often embossed or inkjetted: dark-on-light OR light-on-dark. We try both polarities.
 *  - The date is rarely in the same place, and sometimes sideways/upside-down. We try rotations only
 *    if the upright passes found nothing.
 *  - The user can box the date; that crop is upscaled, which helps most on curved packs.
 *  - Every pass is parsed separately and dates that show up in several passes get more trust.
 */
(function () {
  'use strict';

  const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  let tessLoading = null;

  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve();
    if (!tessLoading) {
      tessLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = TESS_URL;
        s.onload = resolve;
        s.onerror = () => { tessLoading = null; reject(new Error('Couldn\'t load the text reader. Check your connection and try again.')); };
        document.head.appendChild(s);
      });
    }
    return tessLoading;
  }

  // ---------- image helpers ----------
  async function loadImage(file) {
    let src;
    try {
      src = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      src = await new Promise((res, rej) => {
        const img = new Image();
        img.onload = () => res(img);
        img.onerror = () => rej(new Error('That file doesn\'t look like an image.'));
        img.src = URL.createObjectURL(file);
      });
    }
    const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight;
    const s = Math.min(1, 2400 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * s));
    c.height = Math.max(1, Math.round(h * s));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c;
  }

  function rotate(canvas, deg) {
    const q = ((deg % 360) + 360) % 360;
    if (q === 0) return canvas;
    const swap = q === 90 || q === 270;
    const c = document.createElement('canvas');
    c.width = swap ? canvas.height : canvas.width;
    c.height = swap ? canvas.width : canvas.height;
    const x = c.getContext('2d');
    x.translate(c.width / 2, c.height / 2);
    x.rotate((q * Math.PI) / 180);
    x.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    return c;
  }

  // Tesseract needs text roughly 30px tall. Small photos/crops are enlarged first; binarising tiny text
  // otherwise closes the loops of 6/8/0 and merges characters (e.g. 2026 read as 2028).
  function upscaleIfSmall(canvas) {
    const longest = Math.max(canvas.width, canvas.height);
    if (longest >= 2000) return canvas;
    const s = Math.min(3, 2400 / longest);
    const c = document.createElement('canvas');
    c.width = Math.round(canvas.width * s);
    c.height = Math.round(canvas.height * s);
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(canvas, 0, 0, c.width, c.height);
    return c;
  }

  function cropUp(canvas, r) {
    const x = Math.max(0, Math.round(r.x)), y = Math.max(0, Math.round(r.y));
    const w = Math.min(canvas.width - x, Math.round(r.w)), h = Math.min(canvas.height - y, Math.round(r.h));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);
    return upscaleIfSmall(c);
  }

  function toGray(canvas) {
    const { width: w, height: h } = canvas;
    const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    const g = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) g[j] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    return g;
  }

  function stretch(g) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i++) hist[g[i]]++;
    const lo = percentile(hist, g.length, 0.02), hi = percentile(hist, g.length, 0.98);
    const span = Math.max(1, hi - lo);
    const out = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) out[i] = ((g[i] - lo) * 255) / span;
    return out;
  }
  function percentile(hist, n, p) {
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * p) return v; }
    return 255;
  }

  function invert(g) {
    const o = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) o[i] = 255 - g[i];
    return o;
  }

  // Local-mean threshold via an integral image: each pixel is compared with the average of its neighbourhood,
  // so a shadowed edge of a bottle and a bright centre are both handled.
  function adaptive(g, w, h, ratio) {
    const win = Math.max(25, Math.round(Math.max(w, h) / 14)) | 1;
    const half = win >> 1;
    const stride = w + 1;
    const integral = new Float64Array(stride * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += g[y * w + x];
        integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + row;
      }
    }
    const out = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - half), y1 = Math.min(h, y + half + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - half), x1 = Math.min(w, x + half + 1);
        const sum = integral[y1 * stride + x1] - integral[y0 * stride + x1] - integral[y1 * stride + x0] + integral[y0 * stride + x0];
        const mean = sum / ((x1 - x0) * (y1 - y0));
        out[y * w + x] = g[y * w + x] < mean * ratio ? 0 : 255;
      }
    }
    return out;
  }

  function grayToCanvas(g, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(w, h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) { img.data[j] = img.data[j + 1] = img.data[j + 2] = g[i]; img.data[j + 3] = 255; }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  const VARIANTS = {
    adaptive: (g, w, h) => adaptive(stretch(g), w, h, 0.9),
    clean: (g) => stretch(g),
    inverse: (g, w, h) => adaptive(stretch(invert(g)), w, h, 0.9), // light text on dark
    soft: (g, w, h) => adaptive(stretch(g), w, h, 0.95),            // faint/low-contrast print
  };

  function makeVariant(base, name) {
    const g = toGray(base);
    return grayToCanvas(VARIANTS[name](g, base.width, base.height), base.width, base.height);
  }

  // ---------- reading ----------
  const PLAN = [
    [0, 'clean'], [0, 'adaptive'], [0, 'inverse'],       // upright first, gentlest processing first
    [90, 'adaptive'], [270, 'adaptive'], [180, 'adaptive'], // sideways / upside-down
    [0, 'soft'],
  ];
  const UPRIGHT = 3;

  // Fold one pass's text into the running tally. A date seen in several passes gets more trust.
  function collect(text, merged, mfgSeen) {
    const parsed = window.DateParse.parse(text || '');
    const seen = new Set();
    parsed.candidates.forEach((c) => {
      if (seen.has(c.iso)) return;
      seen.add(c.iso);
      const prev = merged.get(c.iso);
      if (prev) { prev.votes++; prev.score = Math.max(prev.score, c.score); if (c.kind === 'expiry') prev.kind = 'expiry'; }
      else merged.set(c.iso, Object.assign({}, c, { votes: 1 }));
    });
    parsed.mfg.forEach((c) => { if (!mfgSeen.has(c.iso)) mfgSeen.set(c.iso, c); });
    (parsed.rejected || []).forEach((r) => { if (!collect.rejected.includes(r)) collect.rejected.push(r); });
  }
  collect.rejected = [];

  function finish(merged, mfgSeen, lines, texts, engine) {
    const name = window.DateParse.guessName(lines);
    return { candidates: rank(merged), mfg: [...mfgSeen.values()], rejected: collect.rejected.slice(), name: name.name, nameAlternatives: name.alternatives, text: texts.join('\n———\n'), engine };
  }

  const toBlob = (canvas) => new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.92));

  // Path 1: the open-source RapidOCR service (if it's running). Deep-learning OCR copes far better with
  // stamped / dot-matrix / curved text, and it wants the photo as-is, with no black-and-white processing.
  async function readWithService(canvas, rect, say) {
    let st;
    try { st = await (await fetch('/api/ocr/status', { credentials: 'same-origin' })).json(); } catch { return null; }
    if (!st || !st.available) return null;

    const base = rect && rect.w > 20 && rect.h > 10 ? cropUp(canvas, rect) : canvas;
    const merged = new Map(), mfgSeen = new Map(), texts = [], lines = [];
    const turns = [0, 90, 270, 180];
    try {
      for (let i = 0; i < turns.length; i++) {
        say(0.1 + (i / turns.length) * 0.8, i === 0 ? 'Reading the label…' : 'Trying another angle…');
        const res = await fetch('/api/ocr', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: await toBlob(rotate(base, turns[i])), credentials: 'same-origin' });
        if (!res.ok) throw new Error('service error');
        const data = await res.json();
        if (data.text && data.text.trim()) texts.push(data.text.trim());
        (data.lines || []).forEach((l) => lines.push({ text: l.text, conf: l.conf, height: l.text_height || l.height }));
        collect(data.text, merged, mfgSeen);
        if (merged.size) break; // found a date upright: no need to rotate
      }
    } catch { return null; } // service hiccup: fall back to the in-browser reader
    return finish(merged, mfgSeen, lines, texts, st.engine || 'RapidOCR');
  }

  // Path 2: Tesseract.js in the browser (always available, weaker on stamped print).
  async function readWithTesseract(canvas, rect, say) {
    say(0.02, 'Loading the text reader (first time takes a moment)…');
    await loadTesseract();

    let current = 0;
    const worker = await window.Tesseract.createWorker('eng', 1, {
      logger: (m) => { if (m.status === 'recognizing text') say((current + m.progress) / Math.min(PLAN.length, 5), `Reading, pass ${current + 1}…`); },
    });

    try {
      await worker.setParameters({ tessedit_pageseg_mode: '11', preserve_interword_spaces: '1', user_defined_dpi: '300' });
      const base = rect && rect.w > 20 && rect.h > 10 ? cropUp(canvas, rect) : upscaleIfSmall(canvas);
      const merged = new Map(), mfgSeen = new Map(), texts = [], lines = [];

      for (current = 0; current < PLAN.length; current++) {
        const [deg, variant] = PLAN[current];
        say(current / 5, current === 0 ? 'Cleaning up the picture…' : `Trying another angle (pass ${current + 1})…`);
        const img = makeVariant(rotate(base, deg), variant);
        const { data } = await worker.recognize(img);
        if (data.text && data.text.trim()) texts.push(data.text.trim());
        (data.lines || []).forEach((l) => {
          if (l.text && l.text.trim()) lines.push({ text: l.text, conf: l.confidence, height: l.bbox ? l.bbox.y1 - l.bbox.y0 : 20 });
        });
        collect(data.text, merged, mfgSeen);

        const top = rank(merged)[0];
        if (top && top.votes >= 2 && top.score >= 90) break;   // two passes agree on a labelled date
        if (current + 1 === UPRIGHT && top) break;             // found something upright: don't bother rotating
      }
      return finish(merged, mfgSeen, lines, texts, 'Tesseract');
    } finally {
      worker.terminate().catch(() => {});
    }
  }

  async function read(canvas, rect, onProgress) {
    const say = (frac, text) => onProgress && onProgress(Math.max(0, Math.min(1, frac)), text);
    say(0.02, 'Getting ready…');
    collect.rejected = [];
    const viaService = await readWithService(canvas, rect, say);
    if (viaService && viaService.candidates.length) return viaService;

    const viaBrowser = await readWithTesseract(canvas, rect, say);
    say(1, 'Done');
    if (!viaService) {
      viaBrowser.engine = 'Tesseract; the RapidOCR service was not reachable from the website';
    } else {
      // The service ran but found no date: keep what it read next to Tesseract's text so we can see why.
      viaBrowser.engine = 'RapidOCR found no date, so Tesseract tried too';
      viaBrowser.text = `[RapidOCR read]\n${viaService.text || '(nothing)'}\n———\n[Tesseract read]\n${viaBrowser.text || '(nothing)'}`;
      if (viaService.name && !viaBrowser.name) { viaBrowser.name = viaService.name; viaBrowser.nameAlternatives = viaService.nameAlternatives; }
    }
    viaBrowser.rejected = collect.rejected.slice();
    return viaBrowser;
  }

  function rank(map) {
    return [...map.values()].sort((a, b) => (b.score + b.votes * 25) - (a.score + a.votes * 25) || b.iso.localeCompare(a.iso));
  }

  // Score each kind by how many of its tell-tale words appear; highest wins. ("Syrup" alone says nothing:
  // chocolate syrup is food, cough syrup is medicine, so food words like COCOA/FOOD/INGREDIENTS outvote it.)
  const CATEGORY_WORDS = {
    medicine: /\b(TABLETS?|CAPSULES?|OINTMENT|DOSAGE|PHARMA\w*|PRESCRIPTION|SUSPENSION|ANTACID|ANTIBIOTIC|PAIN\s*RELIEF|I\.?P\.?|B\.?P\.?|SCHEDULE\s*H|RX|COUGH|DROPS|PARACETAMOL|INJECTION|SYRUP)\b/g,
    cosmetic: /\b(CREAM|LOTION|SHAMPOO|SERUM|SPF|SUNSCREEN|CONDITIONER|MOISTURI[SZ]ER|LIPSTICK|LIP|FACE|SKIN|MASCARA|FOUNDATION|COSMETIC|PERFUME|DEODORANT|HAIR|SOAP|CLEANSER|TONER)\b/g,
    food: /\b(INGREDIENTS|NUTRITION\w*|FSSAI|VEG\w*|FLAVOU?R\w*|SUGAR|SERVING|CALORIES|PROTEIN|SALT|JUICE|MILK|BISCUITS?|SNACKS?|FOOD|COCOA|CHOCOLATE|ALLERGEN\w*|CARBOHYDRATES?|FAT|ENERGY|KCAL|NOODLES|CEREAL|SAUCE|BEVERAGE)\b/g,
  };

  function guessCategory(text) {
    const t = String(text || '').toUpperCase();
    let best = 'other', top = 0;
    for (const [kind, re] of Object.entries(CATEGORY_WORDS)) {
      const n = (t.match(re) || []).length;
      if (n > top) { top = n; best = kind; }
    }
    return best;
  }

  window.Scanner = { loadImage, rotate, read, guessCategory };
})();