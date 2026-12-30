'use strict';
// Talks to the local Python OCR service (ocr-service/app.py).
// OCR_SERVICE_URL defaults to http://127.0.0.1:5005. Set it to empty in .env to turn the service off.

const base = () => String(process.env.OCR_SERVICE_URL === undefined ? 'http://127.0.0.1:5005' : process.env.OCR_SERVICE_URL).replace(/\/$/, '');

async function status() {
  if (!base()) return { available: false };
  try {
    const r = await fetch(base() + '/health', { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return { available: false };
    const j = await r.json();
    return { available: true, engine: j.engine };
  } catch {
    return { available: false };
  }
}

async function recognize(buffer) {
  if (!base()) throw new Error('OCR service is turned off');
  const r = await fetch(base() + '/ocr', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buffer,
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`OCR service answered ${r.status}`);
  return r.json();
}

module.exports = { status, recognize };
