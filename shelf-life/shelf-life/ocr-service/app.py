"""
Local OCR service for Shelf Life (open source: RapidOCR / PaddleOCR models via ONNX Runtime).

    pip install -r requirements.txt
    python app.py            # listens on http://127.0.0.1:5005

The Node server forwards photos here. It only listens on localhost.
Set OCR_FAKE=1 to run with a canned engine (for testing the plumbing without models).
"""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np

HOST = "127.0.0.1"
PORT = int(os.environ.get("OCR_PORT", "5005"))
MAX_BYTES = 12 * 1024 * 1024
MAX_SIDE = 2600  # larger photos are shrunk first: faster, and no accuracy gain

_engine = None
_name = ""


def load_engine():
    """Create the OCR engine once. Supports both the new `rapidocr` package and the older `rapidocr_onnxruntime`."""
    global _engine, _name
    if _engine is not None:
        return
    if os.environ.get("OCR_FAKE"):
        _name = "fake"
        box = [[10, 10], [310, 10], [310, 50], [10, 50]]
        box2 = [[10, 70], [190, 70], [190, 110], [10, 110]]
        box3 = [[200, 72], [330, 72], [330, 112], [200, 112]]
        _engine = lambda img: ([[box, "Meadow Lea", "0.98"], [box2, "BEST BEFORE", "0.95"], [box3, "29 SEP 2027", "0.93"]], [0.01])
        return
    try:
        from rapidocr import RapidOCR  # new package (v2+)
        _name = "RapidOCR"
    except ImportError:
        try:
            from rapidocr_onnxruntime import RapidOCR  # older package
            _name = "RapidOCR"
        except ImportError:
            sys.exit("RapidOCR is not installed. Run:  pip install -r requirements.txt")
    _engine = RapidOCR()


def run_ocr(img):
    """Returns [{text, conf (0-100), x, y, width, height}] for every text box found."""
    load_engine()
    out = _engine(img)
    items = []
    if hasattr(out, "txts"):  # rapidocr >= 2: result object
        if out.txts is None:
            return []
        boxes = out.boxes if out.boxes is not None else [None] * len(out.txts)
        scores = out.scores if out.scores is not None else [0.0] * len(out.txts)
        items = list(zip(boxes, out.txts, scores))
    else:  # older: (list_of_[box, text, score], timings)
        res = out[0] if isinstance(out, tuple) else out
        items = [(r[0], r[1], r[2]) for r in (res or [])]

    lines = []
    for box, text, score in items:
        text = str(text).strip()
        if not text:
            continue
        if box is not None and len(box):
            xs = [float(p[0]) for p in box]
            ys = [float(p[1]) for p in box]
            x, y, w, h = min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)
        else:
            x = y = 0.0
            w = h = 20.0
        # For sideways text the box is tall and thin: its character size is the SHORT side, not the length.
        text_h = w if (h > w * 1.5 and len(text) >= 3) else h
        lines.append({"text": text, "conf": float(score) * 100.0, "x": x, "y": y, "width": w, "height": h, "text_height": text_h})
    return lines


def join_rows(lines):
    """Boxes on the same visual row (e.g. 'BEST BEFORE' and '29 SEP 09') are joined left-to-right."""
    rows = []
    for ln in sorted(lines, key=lambda l: l["y"] + l["height"] / 2):
        cy = ln["y"] + ln["height"] / 2
        if rows and abs(cy - rows[-1]["cy"]) < 0.6 * max(ln["height"], rows[-1]["h"]):
            rows[-1]["items"].append(ln)
            rows[-1]["h"] = max(rows[-1]["h"], ln["height"])
        else:
            rows.append({"cy": cy, "h": ln["height"], "items": [ln]})
    return "\n".join(" ".join(i["text"] for i in sorted(r["items"], key=lambda i: i["x"])) for r in rows)


def decode(data):
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("That isn't an image I can read.")
    h, w = img.shape[:2]
    if max(h, w) > MAX_SIDE:
        s = MAX_SIDE / max(h, w)
        img = cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    return img


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "engine": _name})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/ocr":
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if n <= 0 or n > MAX_BYTES:
                return self._json(413, {"error": "image missing or too large"})
            img = decode(self.rfile.read(n))
            lines = run_ocr(img)
            self._json(200, {"engine": _name, "lines": lines, "text": join_rows(lines)})
        except ValueError as e:
            self._json(400, {"error": str(e)})
        except Exception as e:  # keep the service alive whatever one photo does
            print("OCR error:", repr(e), file=sys.stderr)
            self._json(500, {"error": "reading failed"})

    def log_message(self, fmt, *args):
        pass  # quiet


if __name__ == "__main__":
    print("Loading OCR engine (first run downloads the models, needs internet)...")
    load_engine()
    print(f"OCR service ready on http://{HOST}:{PORT}  (engine: {_name})")
    try:
        ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        pass