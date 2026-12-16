# AGENTS.md

## Project layout

- The repository root contains both the viewer and the scans. `serve.py`, `index.html.j2`, `index.css`, and `index.js` sit next to `README.md` and `OCR.md`.
- Schematic JPEGs live in device directories at the root, optionally under `Ревизия N`. `GROUP_TITLES` in `serve.py` controls which directories appear and in what order. Numeric suffixes such as `(2)` group alternative scans into one catalog entry. `Документация/` is not part of the viewer catalog.
- `/schematic/` is an HTTP route for catalog images, not a directory or symlink.
- `.ai/` contains local OCR tooling, work artifacts, and viewer tests. It is ignored by Git and is not needed to run the viewer.

## Embedded OCR

- Follow `OCR.md`: UTF-8 JSON v1 in JPEG `APP15` segments tagged `ISKRAOCR`, optionally compressed with zlib. The payload contains text blocks (`b`), component descriptions (`d`), and notes (`n`). Box coordinates are normalized to 0–10000 after EXIF orientation.
- Read OCR directly from JPEGs for search and overlays. Do not add sidecars or run recognition at runtime.
- When saving edits, replace only OCR segments and preserve the image data, component descriptions, and notes. Invalidate search and OCR status caches after a write.

## Development

- Run the viewer with `uv run serve.py`. Check JavaScript with `node --check index.js`.
- Keep the viewer simple: vanilla JS, no build step, and all viewer Python in `serve.py`, organized into clear sections.
- Keep local viewer tests in `.ai/tests/`. Run them from the repository root with `uv run --with-requirements serve.py --with httpx python -m unittest discover -s .ai/tests`.
- Keep UI text in Russian and the README focused on setup and launch.
