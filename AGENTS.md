# AGENTS.md

## Development

- Run the viewer with `uv run serve.py`. Check JavaScript with `node --check web/index.js`.
- Keep the viewer simple: vanilla JS, a small Python server, and ready-to-serve JSON. Do not add a build step or runtime OCR.
- Keep all viewer Python code in `serve.py`, organized into clear sections. Local tests stay in the ignored `tests/` directory.
- Keep UI text in Russian.
- Keep README focused on setup and launch.
