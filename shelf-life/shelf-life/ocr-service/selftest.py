"""Check the engine on one photo, without the website:   python selftest.py path/to/photo.jpg"""
import sys

import app

if len(sys.argv) < 2:
    sys.exit("usage: python selftest.py photo.jpg")
with open(sys.argv[1], "rb") as f:
    img = app.decode(f.read())
lines = app.run_ocr(img)
print(f"engine: {app._name}   boxes: {len(lines)}\n")
for l in lines:
    print(f"{l['conf']:5.1f}%  h={l['height']:4.0f}  {l['text']}")
print("\n--- joined by row ---")
print(app.join_rows(lines))
