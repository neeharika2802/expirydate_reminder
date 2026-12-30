# Shelf Life

Expiry-date reminders for medicines, food and cosmetics.

- Log in (email + password, stored hashed in PostgreSQL)
- Add an item by hand, **or** scan its label: the browser runs OCR, finds the expiry date and a likely product name, and you confirm before saving
- Reminders arrive as browser notifications (Web Push), even when the site is closed: 30 days out, 7 days, the day before, and the day itself. No email.

## Run it

1. **Database.** Create a PostgreSQL database, e.g. `createdb shelflife`
   (or use a free Neon / Supabase / Render Postgres and copy its connection string).
2. **Config.** A ready-to-use `.env` is included for local dev. Edit `DATABASE_URL` in it to match your Postgres.
   For anything public, make fresh secrets with `npm run keys` and paste them into `.env`.
3. **Start.**
   ```
   npm install
   npm start          # http://localhost:3000
   ```
   Tables are created automatically on start (`npm run db:init` does it on demand).
4. **Tests** (date parser): `npm test`

## Better label reading (RapidOCR, optional but recommended)

The browser reader (Tesseract.js) struggles with stamped / dot-matrix dates on curved packs. The open-source
**RapidOCR** engine (PaddleOCR models, ONNX) is much stronger on those. It runs as a small local service:

1. Install Python 3.12 (python.org, tick "Add to PATH"), then in a **second terminal**:
   ```
   cd ocr-service
   pip install -r requirements.txt
   python app.py
   ```
   The first start downloads the models (needs internet). Leave it running next to `npm start`.
2. Check the engine on any photo without the website: `python selftest.py photo.jpg`
3. That's it: the scanner tries the service first and silently falls back to the browser reader if it's off.
   The "What I read" box in the result shows which engine was used.

If `pip install rapidocr` fails on your Python version, use Python 3.12, or try `pip install rapidocr-onnxruntime`.

## `.env`

| Key | What it is |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `DATABASE_SSL` | `true` for most hosted Postgres (Neon, Supabase, Render) |
| `JWT_SECRET` | Signs the login cookie. Keep it secret, 24+ chars |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Identify your server to browser push services |
| `VAPID_SUBJECT` | `mailto:` address or https URL of yours |
| `OCR_SERVICE_URL` | Where the RapidOCR service listens (default `http://127.0.0.1:5005`; empty = off) |
| `REMIND_AFTER_HOUR` | Earliest local hour a reminder may be sent (default 8) |
| `PORT`, `NODE_ENV` | Set `NODE_ENV=production` when deployed behind HTTPS |

## Things to know

- **Notifications need HTTPS** (or `localhost`). On iPhone they only work after "Add to Home Screen".
- **The reminder job** runs every 30 minutes inside the server, so the server must be running. A free host that sleeps will delay reminders until it wakes.
- **OCR** runs in the browser with Tesseract.js, loaded from a CDN the first time (needs internet; no image is uploaded to your server).
- **Reading dates**: `public/js/dateparse.js` handles `EXP 03/2027`, `15-08-2027`, `12MAR27`, `MAR 2027`, `2027/09/30`, "best before 18 months from manufacture", and common OCR slips (`O3/2O27`). dd/mm is assumed over mm/dd when ambiguous (change with `order: 'MDY'`).
- **Curved or glossy packs**: the scanner uses a local adaptive threshold, tries both dark-on-light and light-on-dark, tries rotations if needed, and lets you draw a box around the date for a sharper read. It is still OCR, so the confirm step matters.

## Layout

```
server.js            API, auth, push, reminder job
ocr-service/        optional Python OCR service (RapidOCR)
lib/ocr-client.js   Node side of that service
db/schema.sql        tables
public/              the website (index.html, css/, js/, sw.js)
public/js/dateparse.js   date + name extraction (tested)
public/js/scan.js        image prep + OCR passes
test/                parser tests
```
