/*
 * dateparse.js — pulls expiry / manufacture dates (and a best-guess product name)
 * out of messy OCR text. Works in the browser and in Node (for the tests).
 *
 * Handles, among others:
 *   EXP 03/2027   EXP: 15-08-2027   BB 12MAR27   Use by MAR 2027   2027/09/30
 *   MFG 04/2025 EXP 03/2027   "Best before 18 months from date of manufacture"
 *   OCR slips like  O3/2O27  (letter O instead of zero) and  JUI -> JUL
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DateParse = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const FULL = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];

  const EXP_KW = /(EXPIRY|EXPIRES|EXPIRATION|EXPD|EXP|E\.X\.P|USE\s*BY|USE\s*BEFORE|BEST\s*BEFORE|BEST\s*BY|BBE|BB|B\/B|CONSUME\s*BEFORE|VALID\s*(?:UP\s*)?(?:TO|TILL|UNTIL))(?![A-Z])/g;
  const MFG_KW = /(MANUFACTURED|MANUFACTURING|MANUFACTURE|MANUF|MFG|MFD|M\.F\.G|MADE|PRODUCED|PRODUCTION|PROD|PACKED|PACKAGED|PKD|PKG|DOM)(?![A-Z])/g;

  const pad = (n) => String(n).padStart(2, '0');
  const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
  const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

  function lev(a, b) {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++)
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return dp[a.length][b.length];
  }

  function monthFromToken(tok, fuzzy) {
    const t = tok.toUpperCase().replace(/\./g, '');
    if (t.length < 3) return null;
    for (let i = 0; i < 12; i++) if (FULL[i].startsWith(t)) return i + 1; // MAR, MARCH, SEPT, JULY
    if (fuzzy && t.length === 3) {
      let hit = null;
      for (let i = 0; i < 12; i++) {
        if (lev(t, MONTHS[i]) === 1) {
          if (hit) return null; // ambiguous misread, don't guess
          hit = i + 1;
        }
      }
      return hit;
    }
    return null;
  }

  function normalize(text) {
    let t = String(text || '').toUpperCase().replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\t\r]+/g, ' ');
    // In digit-looking tokens, treat O/I/L/| as 0/1/1 (common OCR confusions).
    t = t.replace(/(?<![A-Z])[0-9OIL|]{1,4}(?:[\/\-. ][0-9OIL|]{1,4}){1,2}(?![A-Z])/g, (m) => {
      if ((m.match(/\d/g) || []).length < 2) return m;
      return m.replace(/[Oo]/g, '0').replace(/[IL|]/g, '1');
    });
    return t;
  }

  function lastKeyword(re, s) {
    re.lastIndex = 0;
    let m, end = -1;
    while ((m = re.exec(s))) end = m.index + m[0].length;
    return end;
  }

  function classify(lines, li, start, end) {
    const line = lines[li];
    const before = line.slice(Math.max(0, start - 35), start);
    const e = lastKeyword(EXP_KW, before);
    const m = lastKeyword(MFG_KW, before);
    if (e >= 0 || m >= 0) return e > m ? 'expiry' : 'mfg';
    if (li > 0) {
      const prev = lines[li - 1].trim();
      if (prev.length <= 18) {
        const pe = lastKeyword(EXP_KW, prev), pm = lastKeyword(MFG_KW, prev);
        if (pe >= 0 || pm >= 0) return pe > pm ? 'expiry' : 'mfg';
      }
    }
    const after = line.slice(end, end + 12);
    if (/^\s*[(\[]?\s*(EXP|EXPIRY|BB|BBE|USE)/.test(after)) return 'expiry';
    if (/^\s*[(\[]?\s*(MFG|MFD|MFR|DOM)/.test(after)) return 'mfg';
    return null;
  }

  function addMonths(c, n) {
    let total = c.y * 12 + (c.m - 1) + n;
    const y = Math.floor(total / 12), m = (total % 12) + 1;
    if (c.precision === 'month') return { y, m, d: dim(y, m), precision: 'month' };
    return { y, m, d: Math.min(c.d, dim(y, m)), precision: 'day' };
  }

  function parse(text, opts) {
    opts = opts || {};
    const now = opts.now || new Date();
    const order = opts.order || 'DMY';
    const nowY = now.getFullYear();
    const lo = nowY - 10, hi = nowY + 15;
    const inWindow = (y) => y >= lo && y <= hi;
    const fullYear = (s) => (s.length === 2 ? 2000 + Number(s) : Number(s));

    const norm = normalize(text);
    const lines = norm.split('\n');
    const cands = [];
    const rejected = [];

    lines.forEach((line, li) => {
      const consumed = [];
      const free = (s, e) => !consumed.some(([a, b]) => s < b && e > a);
      const push = (mt, y, m, d, precision, extra) => {
        const s = mt.index, e = s + mt[0].length;
        if (m < 1 || m > 12) return;
        if (d !== null && (d < 1 || d > dim(y, m))) return;
        const kind = classify(lines, li, s, e);
        if (extra && extra.needsKeyword && !kind) return;
        consumed.push([s, e]);
        if (!inWindow(y)) { // looks like a date but the year is implausible: remember it so we can tell the user
          if (!rejected.includes(mt[0].trim())) rejected.push(mt[0].trim());
          return;
        }
        let day = d;
        if (day === null) day = kind === 'mfg' ? 1 : dim(y, m);
        cands.push(Object.assign({ iso: iso(y, m, day), y, m, d: day, precision, raw: mt[0].trim(), kind, line: li, ambiguous: false }, extra && extra.flags));
      };
      const run = (re, fn) => { for (const mt of line.matchAll(re)) if (free(mt.index, mt.index + mt[0].length)) fn(mt); };

      // 2027-09-30
      run(/(?<![0-9])(20\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?![0-9])/g, (mt) =>
        push(mt, +mt[1], +mt[2], +mt[3], 'day'));

      // 12 MAR 2027 / 12-MAR-27 / 12MAR27
      run(/(?<![A-Z0-9])(\d{1,2})\s*[\-\/.]?\s*([A-Z]{3,9})\.?\s*[\-\/.,]?\s*(\d{4}|\d{2})(?![0-9])/g, (mt) => {
        const mo = monthFromToken(mt[2], true);
        if (mo) push(mt, fullYear(mt[3]), mo, +mt[1], 'day');
      });

      // MAR 12, 2027
      run(/(?<![A-Z0-9])([A-Z]{3,9})\.?\s*[\-\/.]?\s*(\d{1,2})(?:ST|ND|RD|TH)?\s*,?\s*[\-\/.]?\s*(\d{4})(?![0-9])/g, (mt) => {
        const mo = monthFromToken(mt[1], true);
        if (mo) push(mt, +mt[3], mo, +mt[2], 'day');
      });

      // 15/08/2027, 15-08-27, 15.08.2027 (same separator twice; spaces need a keyword)
      run(/(?<![0-9])(\d{1,2})([\/\-. ])(\d{1,2})\2(\d{4}|\d{2})(?![0-9])/g, (mt) => {
        let a = +mt[1], b = +mt[3], d, m, ambiguous = false;
        if (a > 12 && b <= 12) { d = a; m = b; }
        else if (b > 12 && a <= 12) { d = b; m = a; }
        else if (a <= 12 && b <= 12) { ambiguous = a !== b; if (order === 'MDY') { m = a; d = b; } else { d = a; m = b; } }
        else return;
        push(mt, fullYear(mt[4]), m, d, 'day', { needsKeyword: mt[2] === ' ', flags: { ambiguous } });
      });

      // MAR 2027 / MARCH-27 / MAR27
      run(/(?<![A-Z0-9])([A-Z]{3,9})\.?\s*[\-\/.,]?\s*(\d{4}|\d{2})(?![0-9])/g, (mt) => {
        const mo = monthFromToken(mt[1], true);
        if (mo) push(mt, fullYear(mt[2]), mo, null, 'month');
      });

      // 03/2027, 03-27, 03 2027 (dots and spaces need a keyword; bare 2-digit years are too noisy)
      run(/(?<![0-9])(\d{1,2})([\/\-. ])(\d{4}|\d{2})(?![0-9])/g, (mt) => {
        const needsKeyword = mt[2] !== '/' && mt[2] !== '-' || mt[3].length === 2;
        push(mt, fullYear(mt[3]), +mt[1], null, 'month', { needsKeyword });
      });
    });

    // "Best before 18 months from date of manufacture"
    const mfgBase = cands.find((c) => c.kind === 'mfg');
    const rel = norm.match(/(?:BEST\s*BEFORE|USE\s*BEFORE|USE\s*BY|USE\s*WITHIN|CONSUME\s*WITHIN|EXPIRY|EXPIRES|EXP|SHELF\s*LIFE|VALID(?:\s*FOR)?)[^0-9\n]{0,20}(\d{1,3})\s*(MONTHS?|MTHS?|MOS?|YEARS?|YRS?|DAYS?)(?![A-Z])[\s\S]{0,40}?(?:MFG|MFD|MANUF\w*|PACK\w*|PROD\w*)/);
    if (rel && mfgBase) {
      const n = +rel[1], unit = rel[2][0];
      let r;
      if (unit === 'D') {
        const t = new Date(Date.UTC(mfgBase.y, mfgBase.m - 1, mfgBase.d) + n * 864e5);
        r = { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), precision: 'day' };
      } else r = addMonths(mfgBase, unit === 'Y' ? n * 12 : n);
      cands.push({ iso: iso(r.y, r.m, r.d), y: r.y, m: r.m, d: r.d, precision: r.precision, raw: rel[0].replace(/\s+/g, ' ').trim(), kind: 'expiry', derived: true, line: -1, ambiguous: false });
    }

    // Score
    const unknown = cands.filter((c) => !c.kind);
    unknown.sort((a, b) => a.iso.localeCompare(b.iso));
    cands.forEach((c) => {
      if (c.kind === 'expiry') c.score = c.derived ? 90 : 100;
      else if (c.kind === 'mfg') c.score = 0;
      else {
        c.score = 40;
        if (unknown.length > 1) {
          if (c === unknown[unknown.length - 1]) c.score += 10;
          else if (c === unknown[0]) { c.kind = 'mfg'; c.guessed = true; c.score = 0; }
        }
        if (mfgBase && c.iso > mfgBase.iso) c.score += 15;
      }
      if (c.y < nowY - 3) c.score -= 20; // very old: more likely a mfg date than something to track
    });

    const expiry = cands.filter((c) => c.kind !== 'mfg').sort((a, b) => b.score - a.score || b.iso.localeCompare(a.iso));
    const seen = new Set();
    const unique = expiry.filter((c) => (seen.has(c.iso) ? false : (seen.add(c.iso), true)));
    return {
      best: unique[0] || null,
      candidates: unique,
      mfg: cands.filter((c) => c.kind === 'mfg'),
      rejected,
      text: norm,
    };
  }

  /*
   * Best guess at the product name from OCR lines.
   * lines: [{ text, conf (0-100), height (px) }]
   */
  const NOISE = /\b(MRP|MFG|MFD|MFR|EXP|EXPIRY|BATCH|B\.?\s?NO|LOT|NET|WT|QTY|PRICE|INR|RS|STORE|KEEP|BEST|USE|BEFORE|DATE|MANUFACTURED|MARKETED|PACKED|INGREDIENTS?|DIRECTIONS?|WARNING|CONTAINS|PRODUCT|CUSTOMER|CARE|WWW|HTTPS?|FSSAI|LIC|BARCODE|ISO|INCL|TAXES|PER|SERVING|DOSAGE|PHARMACIST|PRESCRIPTION|SCHEDULE|REFRIGERAT\w*|CONTINUOUSLY|RESULTS?|CONTENT|INCLUSIVE|ALL|TAX|TAXES|DISPOSE|RECYCLE|ADDRESS|CONSUME|USE-BY|USEBY|LICENCE|LICENSE|NUMBER|MANUFACTURING|CHARACTERS|BATCH|PASTEURI[SZ]ED|STANDARDI[SZ]ED)\b/;

  // Garbled versions of label boilerplate ("Usey ddate" for "Use-by date") are still boilerplate.
  const FUZZY_NOISE = ['DATE', 'USEBY', 'BEFORE', 'BATCH', 'EXPIRY', 'EXPIRES', 'BEST', 'NETWT'];
  function looksLikeNoise(t) {
    return t.toUpperCase().split(/[\s\-]+/).some((w) =>
      w.length >= 4 && w !== 'DATES' && FUZZY_NOISE.some((n) => Math.abs(w.length - n.length) <= 1 && lev(w, n) <= 1));
  }
  // Real words have vowels and aren't absurdly long; "Maketagredndanrd-300" is OCR soup.
  function looksLikeGibberish(t) {
    const words = t.split(/[\s\-]+/).filter(Boolean);
    return words.some((w) => w.length > 15) || !words.some((w) => /[AEIOUYaeiouy]/.test(w) || w.length <= 3);
  }

  function titleCase(s) {
    if (s !== s.toUpperCase()) return s;
    return s.toLowerCase().replace(/(^|[\s\-])([a-z])/g, (_, p, c) => p + c.toUpperCase());
  }

  function guessName(lines) {
    const scored = [];
    const seen = new Set();
    (lines || []).forEach((l) => {
      let t = String(l.text || '').replace(/[^A-Za-z0-9&'\- ]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (t.length < 3 || t.length > 45) return;
      const letters = (t.match(/[A-Za-z]/g) || []).length;
      if (letters / t.length < 0.7) return;
      if ((t.match(/\d/g) || []).length > 3) return;
      if (NOISE.test(t.toUpperCase()) || looksLikeNoise(t) || looksLikeGibberish(t)) return;
      const words = t.split(' ').filter((w) => w.length > 1);
      if (!words.length || words.length > 5) return;
      const key = t.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const conf = l.conf == null ? 60 : l.conf;
      const h = l.height || 20;
      // Product names are short and big. Sentences ("keep under refrigeration", "for best results") are not.
      const sentence = /\b(THE|OF|AND|FOR|UNDER|WITH|UNTIL|BELOW|ABOVE|IN|TO|IS|ARE|YOUR|OUR|ON|AT|BY|FROM)\b/i.test(t) ? 0.35 : 1;
      const brevity = words.length === 1 ? 1.2 : words.length <= 3 ? 1.1 : 0.8;
      scored.push({ name: titleCase(t), score: conf * Math.pow(h, 0.8) * brevity * sentence });
    });
    scored.sort((a, b) => b.score - a.score);
    return { name: scored[0] ? scored[0].name : '', alternatives: scored.slice(1, 4).map((s) => s.name) };
  }

  return { parse, guessName, normalize };
});