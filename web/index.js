const list = document.querySelector('#schematics');
const searchForm = document.querySelector('#search-form');
const searchInput = document.querySelector('#search-query');
const clearSearch = document.querySelector('#clear-search');
const searchStatus = document.querySelector('#search-status');
const viewport = document.querySelector('#viewport');
const sheet = document.querySelector('#sheet');
const image = document.querySelector('#schematic');
const textLayer = document.querySelector('#text-layer');
const status = document.querySelector('#status');
const textPopup = document.querySelector('#text-popup');
const popupText = document.querySelector('#popup-text');
const closePopup = document.querySelector('#close-popup');
const filenameButton = document.querySelector('#filename');
const filenamePopup = document.querySelector('#filename-popup');
const schematicHeading = document.querySelector('.schematic-heading');
const variantSelect = document.querySelector('#variant');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const reset = document.querySelector('#reset');

const searchDelay = 180;
const minScale = 0.25;
const maxScale = 32;
const zoomStep = 1.25;
const sheetPadding = 16;
const dragThreshold = 5;
const wheelHistoryInterval = 200;
const schematicsByFilename = new Map();
const schematicsByPath = new Map();
const variantsById = new Map();
const schematicsById = new Map();
const ocrBlocksByIndex = new Map();
const defaultView = { x: 0, y: 0, scale: 1 };

let selection;
let ocrController;
let drag;
let scale = defaultView.scale;
let x = defaultView.x;
let y = defaultView.y;
let popupSource;
let lastWheelTime = -Infinity;
let searchTimer;
let searchController;
let renderedQuery = '';
let renderedFile;
let previousSchematic;
let highlightedIndices = new Set();

function positionTextPopup() {
  if (textPopup.hidden || !popupSource) return;

  const bounds = viewport.getBoundingClientRect();
  const anchor = popupSource.getBoundingClientRect();
  const width = textPopup.offsetWidth;
  const gap = 10;
  const padding = 8;
  const spaceAbove = anchor.top - bounds.top - gap - padding;
  const spaceBelow = bounds.bottom - anchor.bottom - gap - padding;
  textPopup.style.maxHeight = '';
  const above = textPopup.offsetHeight > spaceBelow && spaceAbove > spaceBelow;
  textPopup.style.maxHeight = `${Math.max(0, Math.floor(above ? spaceAbove : spaceBelow))}px`;
  const height = textPopup.offsetHeight;
  const center = (anchor.left + anchor.right) / 2 - bounds.left;
  const left = Math.max(padding, Math.min(bounds.width - width - padding, center - width / 2));
  const anchorY = above ? anchor.top - height - gap : anchor.bottom + gap;
  const top = Math.max(padding, Math.min(bounds.height - height - padding, anchorY - bounds.top));

  textPopup.style.left = `${left}px`;
  textPopup.style.top = `${top}px`;
  textPopup.style.setProperty('--arrow-x', `${Math.max(12, Math.min(width - 12, center - left))}px`);
  textPopup.classList.toggle('above', above);
}

function showText(block, keyboard = false) {
  popupSource = block;
  textPopup.hidden = false;
  popupText.textContent = block.getAttribute('aria-label');
  if (keyboard) textPopup.focus({ preventScroll: true });
  positionTextPopup();
}

function hideText(restoreFocus = false) {
  if (restoreFocus) popupSource?.focus({ preventScroll: true });
  textPopup.hidden = true;
  popupText.textContent = '';
  popupSource = null;
}

function showFilename(open) {
  filenamePopup.hidden = !open;
  filenameButton.setAttribute('aria-expanded', String(open));
}

function showStatus(message) {
  status.textContent = message;
  status.hidden = !message;
  sheet.hidden = Boolean(message);
  viewport.classList.toggle('ready', !message);
  updateControls();
}

function updateControls() {
  zoomIn.disabled = sheet.hidden || scale >= maxScale;
  zoomOut.disabled = sheet.hidden || scale <= minScale;
  reset.disabled = sheet.hidden;
}

function render() {
  sheet.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  updateControls();
}

function fit() {
  if (sheet.hidden) return;

  const { naturalWidth, naturalHeight } = image;
  const ratio = Math.min(
    Math.max(1, viewport.clientWidth - sheetPadding * 2) / naturalWidth,
    Math.max(1, viewport.clientHeight - sheetPadding * 2) / naturalHeight,
    1,
  );

  sheet.style.width = `${naturalWidth * ratio}px`;
  sheet.style.height = `${naturalHeight * ratio}px`;
  positionTextPopup();
}

function setView(view) {
  ({ x, y, scale } = view);
  render();
}

function resetView() {
  setView(defaultView);
  saveView();
}

function zoom(factor, anchorX = 0, anchorY = 0, wheelTime = -Infinity) {
  if (sheet.hidden) return;
  const next = Math.max(minScale, Math.min(maxScale, scale * factor));
  if (next === scale) return;

  hideText();
  const ratio = next / scale;
  x = anchorX + (x - anchorX) * ratio;
  y = anchorY + (y - anchorY) * ratio;
  scale = next;
  render();
  saveView(wheelTime - lastWheelTime < wheelHistoryInterval);
  lastWheelTime = wheelTime;
}

function validTextBox(box, width, height) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return false;

  const [left, top, right, bottom] = box;
  return left >= 0 && top >= 0 && right > left && bottom > top &&
    right <= width && bottom <= height;
}

function syncHighlights() {
  if (!ocrBlocksByIndex.size) return;
  const result = list.querySelector(`button[data-schematic="${CSS.escape(selection.logicalId)}"][data-matches]`);
  const matchesById = JSON.parse(result?.dataset.matches ?? '{}');
  const matches = new Set((Object.hasOwn(matchesById, selection.id) ? matchesById[selection.id] : []).map(String));
  for (const index of highlightedIndices) {
    if (!matches.has(index)) ocrBlocksByIndex.get(index)?.classList.remove('search-match');
  }
  for (const index of matches) {
    if (!highlightedIndices.has(index)) ocrBlocksByIndex.get(index)?.classList.add('search-match');
  }
  highlightedIndices = matches;
}

function renderTextLayer(blocks, width, height) {
  const fragment = document.createDocumentFragment();

  for (const [index, entry] of blocks.entries()) {
    const { bbox, text } = entry ?? {};
    if (typeof text !== 'string' || !text.trim() || !validTextBox(bbox, width, height)) continue;

    const [left, top, right, bottom] = bbox;
    const block = document.createElement('button');
    block.type = 'button';
    block.className = 'text-block';
    block.dataset.ocrIndex = index;
    ocrBlocksByIndex.set(block.dataset.ocrIndex, block);
    block.setAttribute('aria-label', text);
    block.style.left = `${left / width * 100}%`;
    block.style.top = `${top / height * 100}%`;
    block.style.width = `${(right - left) / width * 100}%`;
    block.style.height = `${(bottom - top) / height * 100}%`;
    block.innerHTML = '<svg aria-hidden="true"><rect width="100%" height="100%" vector-effect="non-scaling-stroke"/></svg>';
    block.addEventListener('click', event => {
      if (!event.detail) showText(block, true);
    });
    fragment.append(block);
  }

  textLayer.replaceChildren(fragment);
  syncHighlights();
}

function stopOcr() {
  ocrController?.abort();
  ocrController = null;
  hideText();
  textLayer.replaceChildren();
  ocrBlocksByIndex.clear();
  highlightedIndices.clear();
}

async function loadOcr(id) {
  ocrController = new AbortController();
  const { signal } = ocrController;

  try {
    const response = await fetch(`ocr/${encodeURIComponent(id)}.json`, { cache: 'no-store', signal });
    if (!response.ok) return;

    const { blocks, width, height } = await response.json();
    if (signal.aborted || selection?.id !== id || !Array.isArray(blocks) ||
      !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return;

    renderTextLayer(blocks, width, height);
  } catch {
    // The image remains usable without an OCR overlay.
  }
}

function saveView(replace = false) {
  lastWheelTime = -Infinity;
  const url = new URL(location.href);
  url.searchParams.set('file', selection.path);
  url.searchParams.delete('row');
  url.searchParams.set('x', x);
  url.searchParams.set('y', y);
  url.searchParams.set('zoom', scale);
  if (url.href === location.href) return;

  if (replace) history.replaceState(history.state, '', url);
  else history.pushState(history.state, '', url);
}

function viewNumber(params, name, fallback) {
  const value = params.get(name)?.trim();
  const number = value ? Number(value) : NaN;
  return Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : fallback;
}

function restoreView() {
  if (drag) endDrag(drag.id, false);
  hideText();
  lastWheelTime = -Infinity;
  const params = new URLSearchParams(location.search);
  const file = params.get('file');
  const requested = schematicsByPath.get(file) ?? schematicsByFilename.get(file);
  const next = requested ?? variantsById.values().next().value?.[0];
  if (!next) return;

  const changed = next !== selection;
  openSchematic(next);
  setView(file !== null && !requested ? defaultView : {
    x: viewNumber(params, 'x', defaultView.x),
    y: viewNumber(params, 'y', defaultView.y),
    scale: Math.max(minScale, Math.min(maxScale, viewNumber(params, 'zoom', defaultView.scale))),
  });
  syncSelection(changed);
  syncHighlights();
}

function openSchematic(next) {
  if (selection === next && image.hasAttribute('src')) return;

  if (selection?.logicalId !== next.logicalId) {
    const variants = variantsById.get(next.logicalId);
    variantSelect.replaceChildren(...variants.map((variant, index) =>
      new Option(`Вариант ${index + 1}`, variant.id)));
    variantSelect.hidden = variants.length < 2;
  }
  selection = next;
  variantSelect.value = next.id;
  filenameButton.textContent = next.label;
  filenamePopup.textContent = next.label;
  schematicHeading.hidden = false;
  showFilename(false);
  stopOcr();
  showStatus('Загрузка схемы…');
  image.alt = next.label;
  image.src = `schematic/${next.path.split('/').map(encodeURIComponent).join('/')}`;
}

function indexSchematics({ pathsById, variantsById: catalogVariants, labelsById }) {
  for (const [logicalId, ids] of Object.entries(catalogVariants)) {
    const label = labelsById[logicalId];
    const variants = ids.map(id => {
      const path = pathsById[id];
      const entry = { id, logicalId, path, label };
      schematicsById.set(id, entry);
      return entry;
    });
    if (variants.length) variantsById.set(logicalId, variants);
  }
  for (const [id, path] of Object.entries(pathsById)) {
    const entry = schematicsById.get(id);
    if (!entry) continue;
    schematicsByPath.set(path, entry);
    const filename = path.split('/').at(-1);
    schematicsByFilename.set(filename, schematicsByFilename.has(filename) ? null : entry);
  }

  if (variantsById.size) {
    restoreView();
    saveView(true);
  } else {
    showStatus('В каталоге нет схем.');
  }
}

function syncSelection(scroll = false) {
  let previous = list.querySelector('#previous-schematic');
  const buttons = [...list.querySelectorAll('button[data-schematic]')]
    .filter(button => !previous?.contains(button));
  const inResults = entry => buttons.some(button => button.dataset.schematic === entry.logicalId);

  if (selection && !inResults(selection)) previousSchematic = selection;
  if (!previousSchematic || inResults(previousSchematic)) {
    previous?.remove();
  } else {
    if (!previous) {
      previous = document.createElement('section');
      previous.id = 'previous-schematic';
      previous.innerHTML = '<h2>Ранее открытый файл</h2><ul><li><button type="button"></button></li></ul>';
      list.prepend(previous);
    }
    const button = previous.querySelector('button');
    button.dataset.schematic = previousSchematic.logicalId;
    button.dataset.variant = previousSchematic.id;
    button.textContent = previousSchematic.label;
    buttons.unshift(button);
  }

  let active;
  for (const button of buttons) {
    if (button.dataset.schematic === selection?.logicalId) {
      button.setAttribute('aria-current', 'true');
      active ??= button;
    } else {
      button.removeAttribute('aria-current');
    }
  }
  if (scroll) active?.scrollIntoView({ block: 'nearest' });
}

function showSearchStatus(message = '') {
  searchStatus.textContent = message;
  searchStatus.hidden = !message;
}

async function refreshResults(query) {
  const controller = new AbortController();
  searchController = controller;
  const url = new URL(location.href);
  const file = url.searchParams.get('file');
  if (query) url.searchParams.set('q', query);
  else url.searchParams.delete('q');

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    if (controller.signal.aborted) return;
    const page = new DOMParser().parseFromString(html, 'text/html');
    const results = page.querySelector('#schematics');
    if (!results) throw new Error('Missing search results');
    const scrollTop = query === renderedQuery ? list.scrollTop : 0;
    list.replaceChildren(...results.childNodes);
    renderedQuery = query;
    renderedFile = file;
    syncSelection();
    syncHighlights();
    list.scrollTop = scrollTop;
    showSearchStatus();
  } catch {
    if (!controller.signal.aborted) showSearchStatus('Не удалось обновить результаты.');
  }
}

function pageQuery() {
  return new URLSearchParams(location.search).get('q')?.trim() ?? '';
}

function updateSearch({ delay = 0, save = false } = {}) {
  clearTimeout(searchTimer);
  searchController?.abort();
  clearSearch.disabled = !searchInput.value;
  if (!searchStatus.hidden) showSearchStatus();
  const query = searchInput.value.trim();
  const apply = () => {
    if (save) {
      const url = new URL(location.href);
      if (query) url.searchParams.set('q', query);
      else url.searchParams.delete('q');
      if (location.href !== url.href) history.replaceState(history.state, '', url);
    }
    if (query !== renderedQuery || (query && renderedFile !== new URLSearchParams(location.search).get('file'))) {
      refreshResults(query);
    }
  };
  if (delay) searchTimer = setTimeout(apply, delay);
  else apply();
}

list.addEventListener('scroll', () => {
  searchForm.classList.toggle('scrolled', list.scrollTop > 0);
});

function selectSchematic(entry) {
  if (!entry || (selection === entry && image.hasAttribute('src'))) return;
  if (drag) endDrag(drag.id);
  const changed = selection !== entry;
  openSchematic(entry);
  syncSelection();
  if (changed) {
    resetView();
    updateSearch({ save: true });
  }
}

list.addEventListener('click', event => {
  const button = event.target.closest('button[data-schematic]');
  if (!button) return;
  const { schematic, variant } = button.dataset;
  const preferred = schematicsById.get(variant);
  selectSchematic(preferred?.logicalId === schematic ? preferred :
    selection?.logicalId === schematic ? selection : variantsById.get(schematic)?.[0]);
});

variantSelect.addEventListener('change', () => selectSchematic(schematicsById.get(variantSelect.value)));

searchInput.addEventListener('input', event => {
  if (!event.isComposing) updateSearch({ delay: searchDelay, save: true });
});
searchForm.addEventListener('submit', event => {
  event.preventDefault();
  updateSearch({ save: true });
});
clearSearch.addEventListener('click', () => {
  searchInput.value = '';
  updateSearch({ save: true });
  searchInput.focus();
});
window.addEventListener('popstate', () => {
  restoreView();
  searchInput.value = pageQuery();
  updateSearch();
});

image.addEventListener('load', () => {
  if (!selection) return;

  showStatus('');
  fit();
  loadOcr(selection.id);
});

image.addEventListener('error', () => {
  stopOcr();
  image.removeAttribute('src');
  showStatus('Не удалось открыть схему.');
});

zoomIn.addEventListener('click', () => zoom(zoomStep));
zoomOut.addEventListener('click', () => zoom(1 / zoomStep));
reset.addEventListener('click', () => {
  hideText();
  resetView();
});
closePopup.addEventListener('click', () => hideText(true));
filenameButton.addEventListener('click', () => showFilename(filenamePopup.hidden));
document.addEventListener('pointerdown', event => {
  if (!filenamePopup.hidden && !filenameButton.parentElement.contains(event.target)) showFilename(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!filenamePopup.hidden) showFilename(false);
  else if (!textPopup.hidden) hideText(textPopup.contains(document.activeElement));
});

viewport.addEventListener('wheel', event => {
  if (sheet.hidden) return;
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
  zoom(Math.exp(-event.deltaY * step * 0.002),
    event.clientX - rect.left - rect.width / 2,
    event.clientY - rect.top - rect.height / 2,
    event.timeStamp);
}, { passive: false });

function textBlockAt(clientX, clientY) {
  let nearestBlock;
  let nearestDistance = Infinity;
  for (const element of document.elementsFromPoint(clientX, clientY)) {
    if (!element.matches('.text-block') || !textLayer.contains(element)) continue;
    const { left, top, width, height } = element.getBoundingClientRect();
    const offsetX = (clientX - left) / width - 0.5;
    const offsetY = (clientY - top) / height - 0.5;
    const distance = Math.hypot(offsetX, offsetY);
    if (distance < nearestDistance) {
      nearestBlock = element;
      nearestDistance = distance;
    }
  }
  return nearestBlock;
}

viewport.addEventListener('pointerdown', event => {
  if (sheet.hidden || drag || event.button !== 0) return;
  event.preventDefault();
  drag = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    block: textBlockAt(event.clientX, event.clientY),
    moved: false,
  };
  viewport.setPointerCapture(drag.id);
});

function pointerDistance(event) {
  return Math.hypot(event.clientX - drag.x, event.clientY - drag.y);
}

viewport.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  if (!drag.moved) {
    if (pointerDistance(event) < dragThreshold) return;
    hideText();
    const transform = new DOMMatrixReadOnly(getComputedStyle(sheet).transform);
    x = transform.e;
    y = transform.f;
    scale = transform.a;
    drag.moved = true;
    viewport.classList.add('dragging');
  }
  x += event.clientX - drag.x;
  y += event.clientY - drag.y;
  drag.x = event.clientX;
  drag.y = event.clientY;
  render();
});

function endDrag(id, save = true) {
  if (drag?.id !== id) return;
  const { moved } = drag;
  drag = null;
  viewport.classList.remove('dragging');
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
  if (save && moved) saveView();
}

viewport.addEventListener('pointerup', event => {
  if (drag?.id !== event.pointerId) return;
  const { block, moved } = drag;
  const clicked = !moved && pointerDistance(event) < dragThreshold;
  const hit = clicked && textBlockAt(event.clientX, event.clientY);
  endDrag(event.pointerId);
  if (hit && hit === block) showText(block);
  else if (clicked) hideText();
});

for (const type of ['pointercancel', 'lostpointercapture']) {
  viewport.addEventListener(type, event => endDrag(event.pointerId));
}

new ResizeObserver(fit).observe(viewport);
renderedQuery = pageQuery();
renderedFile = new URLSearchParams(location.search).get('file');
searchInput.value = renderedQuery;
clearSearch.disabled = !renderedQuery;
try {
  const response = await fetch('catalog.json');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  indexSchematics(await response.json());
} catch {
  showStatus('Не удалось загрузить каталог схем.');
}
