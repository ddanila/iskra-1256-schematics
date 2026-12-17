"""Build a searchable copy with DjVuLibre. Preserve the original scan."""
import json
from pathlib import Path
import re
import subprocess
import sys

folder = Path(__file__).resolve().parent
original = folder / '3.060.048 ТО.djvu'
target = Path(sys.argv[1])
text = (folder / 'OCR.txt').read_text(encoding='utf-8')
pages = re.split(r'^\[Скан (\d+)\]\n', text, flags=re.M)
sizes = subprocess.check_output(['djvused', original, '-e', 'size'], text=True).splitlines()
if pages[1::2] != [str(i + 1) for i in range(len(sizes))]:
    raise SystemExit('Нумерация сканов не совпадает с оригиналом')
commands = []
for number, (size, page) in enumerate(zip(sizes, pages[2::2]), 1):
    w, h = re.fullmatch(r'width=(\d+) height=(\d+)', size).groups()
    quoted = json.dumps(page.strip(), ensure_ascii=False)
    commands.append(f'select {number}\nset-txt\n(page 0 0 {w} {h} {quoted})\n.\n')
with target.open('xb') as out:
    out.write(original.read_bytes())
try:
    subprocess.run(['djvused', '-s', target], input=''.join(commands).encode(), check=True)
except Exception:
    target.unlink()
    raise
