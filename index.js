// Catalog

const list = document.querySelector('#schematics');
const filenameButton = document.querySelector('#filename');
const filenamePopup = document.querySelector('#filename-popup');
const schematicHeading = document.querySelector('.schematic-heading');
const variantSelect = document.querySelector('#variant');

const schematicsByFilename = new Map();
const schematicsByPath = new Map();
const variantsById = new Map();
const schematicsById = new Map();
const ocrDotsById = new Map();

let selection;
let previousSchematic;

// A sidebar entry has one logical ID, but each variant has its own image and OCR.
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
}

function resolveVariant({ schematic, variant }) {
  const active = selection?.logicalId === schematic ? selection : undefined;
  if (active && !renderedQuery) return active;

  const preferred = schematicsById.get(variant);
  if (preferred?.logicalId === schematic) return preferred;
  return active ?? variantsById.get(schematic)?.[0];
}

function rememberOcrDots(results) {
  for (const button of results.querySelectorAll('button[data-schematic]')) {
    ocrDotsById.set(button.dataset.schematic, button.querySelector('.ocr-dot')?.cloneNode(true));
  }
}

function updateOcrDot(logicalId, status) {
  const label = {
    missing: 'Нет распознанного текста',
    partial: 'OCR не завершён',
    complete: 'OCR завершён',
  }[status];
  if (!label) return;

  const dot = document.createElement('span');
  dot.className = `ocr-dot ocr-dot-${status}`;
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', label);
  dot.title = label;
  ocrDotsById.set(logicalId, dot);

  for (const button of list.querySelectorAll(`button[data-schematic="${CSS.escape(logicalId)}"]`)) {
    button.querySelector('.ocr-dot')?.remove();
    button.append(dot.cloneNode(true));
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
    const dot = ocrDotsById.get(previousSchematic.logicalId);
    if (dot) button.append(dot.cloneNode(true));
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

function showFilename(open) {
  filenamePopup.hidden = !open;
  filenameButton.setAttribute('aria-expanded', String(open));
}

function initCatalog() {
  list.addEventListener('click', event => {
    const button = event.target.closest('button[data-schematic]');
    if (!button) return;
    navigate(resolveVariant(button.dataset));
  });
  variantSelect.addEventListener('change', () => navigate(schematicsById.get(variantSelect.value)));
  filenameButton.addEventListener('click', () => showFilename(filenamePopup.hidden));
  document.addEventListener('pointerdown', event => {
    if (!filenamePopup.hidden && !filenameButton.parentElement.contains(event.target)) showFilename(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!filenamePopup.hidden) showFilename(false);
    else if (!textPopup.hidden) hideText(textPopup.contains(document.activeElement));
  });
}

// Navigation and history

let viewUrl = location.href;
let viewPosition = history.state?.viewerPosition ?? 0;
let restoringHistory = false;

function saveView(replace = false) {
  lastWheelTime = -Infinity;
  const url = new URL(location.href);
  url.searchParams.set('file', selection.path);
  url.searchParams.delete('row');
  url.searchParams.set('x', x);
  url.searchParams.set('y', y);
  url.searchParams.set('zoom', scale);
  if (url.href === location.href) return;

  writeViewUrl(url, replace);
}

function writeViewUrl(url, replace) {
  const state = { ...history.state, viewerPosition: replace ? viewPosition : ++viewPosition };
  if (replace) history.replaceState(state, '', url);
  else history.pushState(state, '', url);
  viewUrl = location.href;
}

function viewNumber(params, name, fallback) {
  const value = params.get(name)?.trim();
  const number = value ? Number(value) : NaN;
  return Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : fallback;
}

function restoreView() {
  const params = new URLSearchParams(location.search);
  const file = params.get('file');
  const requested = schematicsByPath.get(file) ?? schematicsByFilename.get(file);
  const next = requested ?? variantsById.values().next().value?.[0];
  if (!next) return;
  const view = file !== null && !requested ? defaultView : {
    x: viewNumber(params, 'x', defaultView.x),
    y: viewNumber(params, 'y', defaultView.y),
    scale: Math.max(minScale, Math.min(maxScale, viewNumber(params, 'zoom', defaultView.scale))),
  };
  return navigate(next, view);
}

function navigate(next, historyView) {
  if (!next) return;
  const changed = next !== selection;
  if (!historyView && !changed && image.hasAttribute('src')) return;
  if (changed && editor) {
    if (!canLeaveEditor()) {
      variantSelect.value = selection.id;
      return false;
    }
    closeEditor(false);
  }
  if (!historyView) flushWheel();
  if (drag) endDrag(drag.id, !historyView);
  cancelBlockMove();
  cancelRectangle();
  hideOcrTools();
  hideText();
  lastWheelTime = -Infinity;
  openSchematic(next);
  if (editor) editor.expandedFit = false;
  if (historyView || changed) setView(historyView ?? defaultView);
  syncSelection(changed && Boolean(historyView));
  syncHighlights();
  if (!historyView && changed) {
    saveView();
    updateSearch({ save: true });
  }
  return true;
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

function restoreHistoryEntry(event) {
  // Even a rejected traversal has already changed location.href.
  if (pendingWheel) {
    const { before } = pendingWheel;
    cancelWheel();
    setView(before);
  }
  if (restoringHistory) {
    restoringHistory = false;
    return;
  }
  const position = event.state?.viewerPosition;
  if (restoreView() === false) {
    // Return to the existing entry without deleting the Forward history.
    if (Number.isInteger(position) && position !== viewPosition) {
      restoringHistory = true;
      history.go(viewPosition - position);
    } else {
      writeViewUrl(viewUrl, true);
    }
    return;
  }
  viewPosition = position ?? viewPosition;
  viewUrl = location.href;
  searchInput.value = pageQuery();
  updateSearch();
}

function initNavigation() {
  history.replaceState({ ...history.state, viewerPosition: viewPosition }, '');
  window.addEventListener('popstate', restoreHistoryEntry);
  image.addEventListener('load', () => {
    if (!selection) return;

    showStatus('');
    layoutSheet();
    loadOcr(selection.id);
  });

  image.addEventListener('error', () => {
    stopOcr();
    image.removeAttribute('src');
    showStatus('Не удалось открыть схему.');
  });
}

// Search

const searchForm = document.querySelector('#search-form');
const searchInput = document.querySelector('#search-query');
const clearSearch = document.querySelector('#clear-search');
const searchStatus = document.querySelector('#search-status');
const searchDelay = 180;
let searchTimer;
let searchController;
let renderedQuery = '';
let renderedFile;
let searchNeedsRefresh = false;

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
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    if (controller.signal.aborted) return;

    const page = new DOMParser().parseFromString(html, 'text/html');
    const results = page.querySelector('#schematics');
    if (!results) throw new Error('Missing search results');

    const scrollTop = query === renderedQuery ? list.scrollTop : 0;
    rememberOcrDots(results);
    list.replaceChildren(...results.childNodes);
    renderedQuery = query;
    renderedFile = file;
    searchNeedsRefresh = false;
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
      if (location.href !== url.href) writeViewUrl(url, true);
    }
    if (searchNeedsRefresh || query !== renderedQuery ||
        (query && renderedFile !== new URLSearchParams(location.search).get('file'))) {
      refreshResults(query);
    }
  };
  if (delay) searchTimer = setTimeout(apply, delay);
  else apply();
}

function invalidateSearch() {
  // Saved blocks can have different indices even when the query is unchanged.
  for (const button of list.querySelectorAll('[data-matches]')) {
    delete button.dataset.matches;
  }
  searchNeedsRefresh = true;
  syncHighlights();
  updateSearch({ save: true });
}

function initSearch() {
  rememberOcrDots(list);
  renderedQuery = pageQuery();
  renderedFile = new URLSearchParams(location.search).get('file');
  searchInput.value = renderedQuery;
  clearSearch.disabled = !renderedQuery;
  list.addEventListener('scroll', () => {
    searchForm.classList.toggle('scrolled', list.scrollTop > 0);
  });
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
}

// Viewport

const viewport = document.querySelector('#viewport');
const sheetFrame = document.querySelector('#sheet-frame');
const sheet = document.querySelector('#sheet');
const image = document.querySelector('#schematic');
const status = document.querySelector('#status');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const reset = document.querySelector('#reset');
const workspace = document.querySelector('.workspace');
const viewerToolbar = document.querySelector('.viewer-toolbar');
const minScale = 0.25;
const maxScale = 32;
const zoomStep = 1.25;
const sheetPadding = 16;
const dragThreshold = 5;
const wheelHistoryInterval = 200;
const defaultView = { x: 0, y: 0, scale: 1 };
let drag;
let scale = defaultView.scale;
let x = defaultView.x;
let y = defaultView.y;
let lastWheelTime = -Infinity;
let pendingWheel;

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
  editOcr.disabled = sheet.hidden || typeof ocrData?.revision !== 'string';
}

function render() {
  sheet.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  sheet.style.setProperty('--ocr-handle-size', `${12 / scale}px`);
  updateControls();
}

function fitRatio(bounds) {
  return Math.min(
    Math.max(1, bounds.width - sheetPadding * 2) / image.naturalWidth,
    Math.max(1, bounds.height - sheetPadding * 2) / image.naturalHeight,
    1,
  );
}

// Keep history, pan and zoom relative to the same frame while the sidebar moves.
function layoutSheet() {
  if (sheet.hidden) return;
  const frame = sheetFrame.getBoundingClientRect();
  const ratio = fitRatio(frame);
  // The viewport and frame share their right and top edges at both breakpoints.
  // Let layout track the animated width without waiting for ResizeObserver.
  sheet.style.left = `calc(100% - ${frame.width / 2}px)`;
  sheet.style.top = `${frame.height / 2}px`;
  sheet.style.width = `${image.naturalWidth * ratio}px`;
  sheet.style.height = `${image.naturalHeight * ratio}px`;
  if (editor?.expandedFit && !pendingWheel && !restoringHistory) {
    const fit = expandedFit(frame);
    if (x !== fit.x || y !== fit.y || scale !== fit.scale) {
      setView(fit);
      saveView(true);
    }
  }
  positionTextPopup();
  positionOcrTools();
}

function setView(view) {
  ({ x, y, scale } = view);
  render();
}

// Project the expanded viewport's fit into normal frame coordinates.
function expandedFit(frame) {
  const full = workspace.getBoundingClientRect();
  return {
    x: (frame.width - full.width) / 2,
    y: (full.height - frame.height) / 2,
    scale: fitRatio(full) / fitRatio(frame),
  };
}

function resetView() {
  flushWheel();
  hideText();
  cancelBlockMove();
  cancelRectangle();
  hideOcrTools();
  if (editor) editor.expandedFit = true;
  setView(editor ? expandedFit(sheetFrame.getBoundingClientRect()) : defaultView);
  saveView();
}

function applyZoom(factor, anchorX, anchorY) {
  const next = Math.max(minScale, Math.min(maxScale, scale * factor));
  if (next === scale) return false;
  const ratio = next / scale;
  x = anchorX + (x - anchorX) * ratio;
  y = anchorY + (y - anchorY) * ratio;
  scale = next;
  return true;
}

function commitZoom(replace = false) {
  if (editor) editor.expandedFit = false;
  hideText();
  hideOcrTools();
  render();
  saveView(replace);
}

function zoomFromCenter(factor) {
  if (sheet.hidden || rectangle || blockMove) return;
  flushWheel();
  const frame = sheetFrame.getBoundingClientRect();
  const bounds = viewport.getBoundingClientRect();
  if (applyZoom(factor, (frame.width - bounds.width) / 2, (bounds.height - frame.height) / 2)) {
    commitZoom();
  }
}

function cancelWheel() {
  if (!pendingWheel) return;
  cancelAnimationFrame(pendingWheel.id);
  pendingWheel = undefined;
}

function flushWheel() {
  if (!pendingWheel) return;
  const { replace, time } = pendingWheel;
  cancelWheel();
  commitZoom(replace);
  lastWheelTime = time;
}

function onWheel(event) {
  if (sheet.hidden) return;
  event.preventDefault();
  if (rectangle || blockMove || restoringHistory) return;

  // Apply each anchor and clamp in order, but paint and write history once per frame.
  const time = event.timeStamp;
  if (pendingWheel && time - pendingWheel.time >= wheelHistoryInterval) flushWheel();
  const before = pendingWheel?.before ?? { x, y, scale };
  const frame = pendingWheel?.frame ?? sheetFrame.getBoundingClientRect();
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
  if (!applyZoom(Math.exp(-event.deltaY * step * 0.002),
    event.clientX - frame.left - frame.width / 2,
    event.clientY - frame.top - frame.height / 2)) return;

  pendingWheel ??= {
    id: requestAnimationFrame(flushWheel), frame, before,
    replace: time - lastWheelTime < wheelHistoryInterval,
  };
  pendingWheel.time = time;
  if (drag) flushWheel();
}

function onPointerDown(event) {
  if (sheet.hidden || drag || rectangle || blockMove || event.button !== 0) return;
  event.preventDefault();
  flushWheel();
  if (editor?.drawing && !editor.saving && startRectangle(event)) return;

  const handle = event.target.closest('.ocr-resize-handle');
  const block = handle?.closest('.text-block') ?? textBlockAt(event.clientX, event.clientY);
  if (block && editor && !editor.drawing && !editor.mergeSelection && !editor.saving) {
    startBlockMove(event, block, Boolean(handle));
    return;
  }

  drag = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    block,
    moved: false,
  };
  viewport.setPointerCapture(drag.id);
}

function pointerDistance(event) {
  return Math.hypot(event.clientX - drag.x, event.clientY - drag.y);
}

function onPointerMove(event) {
  if (blockMove?.id === event.pointerId) {
    updateBlockMove(event);
    return;
  }
  if (rectangle?.id === event.pointerId) {
    updateRectangle(event);
    return;
  }
  if (!drag && editor && !editor.drawing && !editor.mergeSelection && !editor.saving && !ocrDialog.open) {
    const block = textBlockAt(event.clientX, event.clientY);
    if (block) showOcrTools(block);
    else scheduleHideOcrTools();
  }
  if (drag?.id === event.pointerId) panTo(event);
}

function panTo(event) {
  if (event.clientX === drag.x && event.clientY === drag.y) return;
  if (!drag.moved) {
    if (pointerDistance(event) < dragThreshold) return;
    hideText();
    hideOcrTools();
    const transform = new DOMMatrixReadOnly(getComputedStyle(sheet).transform);
    x = transform.e;
    y = transform.f;
    scale = transform.a;
    if (editor) editor.expandedFit = false;
    drag.moved = true;
    viewport.classList.add('dragging');
  }
  x += event.clientX - drag.x;
  y += event.clientY - drag.y;
  drag.x = event.clientX;
  drag.y = event.clientY;
  render();
}

function endDrag(id, save = true) {
  if (drag?.id !== id) return;
  const { moved } = drag;
  drag = null;
  viewport.classList.remove('dragging');
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
  if (save && moved) saveView();
}

function onPointerUp(event) {
  if (blockMove?.id === event.pointerId) {
    finishBlockMove(event);
    return;
  }
  if (rectangle?.id === event.pointerId) {
    const bbox = updateRectangle(event);
    const drawn = Math.hypot(event.clientX - rectangle.x, event.clientY - rectangle.y) >= dragThreshold;
    cancelRectangle();
    if (drawn && validTextBox(bbox, ocrData.width, ocrData.height)) editBlock(null, bbox);
    return;
  }
  if (drag?.id !== event.pointerId) return;
  panTo(event);
  const { block, moved } = drag;
  const clicked = !moved;
  const hit = clicked && textBlockAt(event.clientX, event.clientY);
  endDrag(event.pointerId);
  if (hit && hit === block) {
    activateBlock(block);
  } else if (clicked) {
    hideText();
    hideOcrTools();
  }
}

function initViewport() {
  // Keep toolbar controls reachable before potentially thousands of OCR buttons.
  viewport.before(viewerToolbar);
  zoomIn.addEventListener('click', () => zoomFromCenter(zoomStep));
  zoomOut.addEventListener('click', () => zoomFromCenter(1 / zoomStep));
  reset.addEventListener('click', resetView);
  viewport.addEventListener('wheel', onWheel, { passive: false });
  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', onPointerUp);
  for (const type of ['pointercancel', 'lostpointercapture']) {
    viewport.addEventListener(type, event => {
      if (blockMove?.id === event.pointerId) cancelBlockMove();
      if (rectangle?.id === event.pointerId) cancelRectangle();
      endDrag(event.pointerId);
    });
  }
  const observer = new ResizeObserver(layoutSheet);
  observer.observe(viewport);
  observer.observe(sheetFrame);
}

// OCR layer

const textLayer = document.querySelector('#text-layer');
const textPopup = document.querySelector('#text-popup');
const popupText = document.querySelector('#popup-text');
const closePopup = document.querySelector('#close-popup');
const ocrBlocksByIndex = new Map();
const previewsByBlock = new WeakMap();
let ocrController;
let popupSource;
let highlightedIndices = new Set();
let ocrData;
let previewMeasure;

function stopOcr() {
  ocrController?.abort();
  ocrController = null;
  ocrData = undefined;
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

    const data = await response.json();
    const { blocks, width, height } = data;
    if (signal.aborted || selection?.id !== id || !Array.isArray(blocks) ||
      !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return;

    ocrData = data;
    renderTextLayer(blocks, width, height);
    updateControls();
  } catch {
    // The image remains usable without an OCR overlay.
  }
}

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

function validTextBox(box, width, height) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return false;

  const [left, top, right, bottom] = box;
  return left >= 0 && top >= 0 && right > left && bottom > top &&
    right <= width && bottom <= height;
}

function syncHighlights() {
  if (editor || !ocrBlocksByIndex.size) return;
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
  ocrBlocksByIndex.clear();
  highlightedIndices.clear();

  for (const [index, entry] of blocks.entries()) {
    const { bbox, text } = entry ?? {};
    if (typeof text !== 'string' || (!editor && !text.trim()) || !validTextBox(bbox, width, height)) continue;

    const block = document.createElement('button');
    block.type = 'button';
    block.className = 'text-block';
    block.classList.toggle('ocr-uncertain', text.includes('?'));
    if (editor?.mergeSelection) markMergeBlock(block, editor.mergeSelection.has(index));
    block.dataset.ocrIndex = index;
    ocrBlocksByIndex.set(block.dataset.ocrIndex, block);
    block.setAttribute('aria-label', text.trim() ? text : 'Пустая рамка OCR');
    placeOcrBox(block, bbox, width, height);
    block.innerHTML = '<svg aria-hidden="true"><rect width="100%" height="100%" vector-effect="non-scaling-stroke"/></svg>';
    if (editor) {
      const handle = document.createElement('span');
      handle.className = 'ocr-resize-handle';
      handle.setAttribute('aria-hidden', 'true');
      block.append(handle);
      if (editor.preview) showBlockPreview(block, text);
    }
    fragment.append(block);
  }

  textLayer.replaceChildren(fragment);
  syncHighlights();
}

// Percentage offsets keep OCR boxes aligned with the image at every zoom level.
function placeOcrBox(element, [left, top, right, bottom], width, height) {
  element.style.left = `${left / width * 100}%`;
  element.style.top = `${top / height * 100}%`;
  element.style.width = `${(right - left) / width * 100}%`;
  element.style.height = `${(bottom - top) / height * 100}%`;
}

function showBlockPreview(block, text) {
  if (!previewsByBlock.has(block)) previewsByBlock.set(block, ocrPreviewText(text));
  block.append(previewsByBlock.get(block));
}

function ocrPreviewText(text) {
  const ns = 'http://www.w3.org/2000/svg';
  const preview = document.createElementNS(ns, 'svg');
  preview.classList.add('ocr-preview-text');
  preview.setAttribute('aria-hidden', 'true');
  if (!previewMeasure) {
    previewMeasure = document.createElement('canvas').getContext('2d');
    previewMeasure.font = '16px sans-serif';
  }
  const lines = text.replaceAll('\t', '    ').split(/\r\n?|\n/);
  let width = 1;
  for (const [index, line] of lines.entries()) {
    const metrics = previewMeasure.measureText(line);
    width = Math.max(width, metrics.width, Math.max(0, metrics.actualBoundingBoxLeft) + metrics.actualBoundingBoxRight);
    const row = document.createElementNS(ns, 'text');
    row.setAttribute('x', '5');
    row.setAttribute('y', 18 + index * 20);
    row.textContent = line;
    preview.append(row);
  }
  preview.setAttribute('viewBox', `0 0 ${Math.ceil(width) + 10} ${lines.length * 20 + 6}`);
  return preview;
}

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

function activateBlock(block, keyboard = false) {
  if (editor?.mergeSelection) selectMergeBlock(block);
  else if (editor) editBlock(Number(block.dataset.ocrIndex));
  else showText(block, keyboard);
}

function revealBlock(block) {
  flushWheel();
  // Measure at the target zoom, not halfway through its CSS transition.
  for (const animation of sheet.getAnimations()) animation.finish();
  const bounds = viewport.getBoundingClientRect();
  const box = block.getBoundingClientRect();
  const top = Math.min(bounds.top + bounds.height / 2, viewerToolbar.getBoundingClientRect().bottom + 8);
  const dx = box.left < bounds.left + 8 || box.right > bounds.right - 8
    ? (bounds.left + bounds.right - box.left - box.right) / 2 : 0;
  const dy = box.top < top || box.bottom > bounds.bottom - 8
    ? (top + bounds.bottom - box.top - box.bottom) / 2 : 0;
  if (!dx && !dy) return;
  if (editor) editor.expandedFit = false;
  lastWheelTime = -Infinity;
  setView({ x: x + dx, y: y + dy, scale });
  // Popups and editor tools need the final anchor immediately.
  for (const animation of sheet.getAnimations()) animation.finish();
}

function initOcrLayer() {
  closePopup.addEventListener('click', () => hideText(true));
  textLayer.addEventListener('focusin', event => {
    const block = event.target.closest('.text-block');
    if (!block) return;
    revealBlock(block);
    if (editor && !editor.drawing && !editor.mergeSelection && !editor.saving) showOcrTools(block);
  });
  textLayer.addEventListener('click', event => {
    // Pointer clicks use overlap-aware hit testing on pointerup.
    if (event.detail) return;
    const block = event.target.closest('.text-block');
    if (block) activateBlock(block, true);
  });
}

// OCR editor

const editOcr = document.querySelector('#edit-ocr');
const ocrToolbar = document.querySelector('#ocr-toolbar');
const ocrPreview = document.querySelector('#ocr-preview');
const ocrDraw = document.querySelector('#ocr-draw');
const ocrMerge = document.querySelector('#ocr-merge');
const ocrMergeLabel = document.querySelector('#ocr-merge-label');
const ocrSave = document.querySelector('#ocr-save');
const ocrExit = document.querySelector('#ocr-exit');
const ocrStatus = document.querySelector('#ocr-status');
const ocrTools = document.querySelector('#ocr-tools');
const ocrHoverText = document.querySelector('#ocr-hover-text');
const ocrOriginal = document.querySelector('#ocr-original');
const ocrDialog = document.querySelector('#ocr-dialog');
const ocrInput = document.querySelector('#ocr-input');
let editor;
let rectangle;
let blockMove;
let hoverIndex;
let hoverTimer;
let textDraft;

function renderEditor() {
  hideOcrTools();
  renderTextLayer(editor.blocks, ocrData.width, ocrData.height);
  updateEditorControls();
}

function editorStatus(message = '') {
  ocrStatus.textContent = message;
  ocrStatus.hidden = !message;
}

function updateEditorControls() {
  ocrPreview.querySelector('#ocr-preview-label').textContent = editor.preview ? 'Текст OCR' : 'Оригинал';
  ocrPreview.setAttribute('aria-pressed', String(editor.preview));
  ocrDraw.setAttribute('aria-pressed', String(editor.drawing));
  ocrMerge.setAttribute('aria-pressed', String(Boolean(editor.mergeSelection)));
  ocrMergeLabel.textContent = editor.mergeSelection
    ? `Объединить (${editor.mergeSelection.size})` : 'Объединить рамки';
  ocrMerge.disabled = editor.saving;
  ocrSave.disabled = !editor.dirty || editor.saving || Boolean(editor.mergeSelection);
  ocrExit.disabled = editor.saving;
  ocrDraw.disabled = editor.saving;
}

function startEditor(moveFocus = true) {
  if (editOcr.disabled || editor || !ocrData) return;
  const focusHidden = document.activeElement.closest('.sidebar, .editor-entry, #text-layer, #text-popup');
  hideText();
  showFilename(false);
  editor = {
    blocks: structuredClone(ocrData.blocks),
    dirty: false, saving: false, preview: false, drawing: false,
  };
  workspace.classList.add('editing-ocr');
  ocrToolbar.hidden = false;
  editorStatus();
  renderEditor();
  if (moveFocus || focusHidden) ocrPreview.focus({ preventScroll: true });
}

function canLeaveEditor() {
  if (editor.saving) return false;
  if (!editor.dirty && !hasTextDraft()) return true;
  return confirm('Есть несохранённые изменения OCR. Выйти без сохранения?');
}

function editorHasFocus() {
  return document.activeElement.closest('#ocr-toolbar, #ocr-tools, #text-layer, #ocr-dialog');
}

function exitEditor(restoreFocus = true) {
  flushWheel();
  if (editor.expandedFit) {
    // Only undo an untouched editor Fit if the returning sidebar would clip it.
    const frame = sheetFrame.getBoundingClientRect();
    const ratio = fitRatio(frame) * scale;
    if (image.naturalWidth * ratio + 2 * Math.abs(x) > frame.width ||
        image.naturalHeight * ratio + 2 * Math.abs(y) > frame.height) {
      setView(defaultView);
      saveView(true);
    }
  }
  closeEditor(restoreFocus);
}

function closeEditor(restoreFocus) {
  cancelBlockMove();
  cancelRectangle();
  if (ocrDialog.open) ocrDialog.close();
  textDraft = undefined;
  hideOcrTools();
  editor = undefined;
  syncUnloadWarning();
  workspace.classList.remove('editing-ocr');
  viewport.classList.remove('drawing-ocr', 'merging-ocr');
  ocrToolbar.hidden = true;
  renderTextLayer(ocrData.blocks, ocrData.width, ocrData.height);
  if (restoreFocus) editOcr.focus({ preventScroll: true });
}

function mutateBlocks(change) {
  change(editor.blocks);
  editorStatus();
  editor.dirty = true;
  syncUnloadWarning();
  renderEditor();
}

function hasTextDraft() {
  return ocrDialog.open && textDraft && ocrInput.value !== textDraft.original;
}

function warnBeforeUnload(event) {
  event.preventDefault();
  event.returnValue = true;
}

function syncUnloadWarning() {
  if (editor?.dirty || editor?.saving || hasTextDraft()) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
}

function toggleOcrPreview() {
  if (rectangle || blockMove) return;
  hideOcrTools();
  editor.preview = !editor.preview;
  for (const [index, block] of ocrBlocksByIndex) {
    if (editor.preview) showBlockPreview(block, editor.blocks[index].text);
    else previewsByBlock.get(block).remove();
  }
  updateEditorControls();
}

function toggleOcrDrawing() {
  if (editor.saving) return;
  if (editor.mergeSelection) stopMerge();
  editor.drawing = !editor.drawing;
  cancelBlockMove();
  cancelRectangle();
  hideOcrTools();
  viewport.classList.toggle('drawing-ocr', editor.drawing);
  updateEditorControls();
}

function markMergeBlock(block, selected) {
  block.classList.toggle('ocr-merge-selected', selected);
  block.setAttribute('aria-pressed', String(selected));
}

function selectMergeBlock(block) {
  const index = Number(block.dataset.ocrIndex);
  const selected = editor.mergeSelection;
  if (selected.has(index)) selected.delete(index);
  else selected.add(index);
  markMergeBlock(block, selected.has(index));
  updateEditorControls();
}

function stopMerge() {
  for (const block of ocrBlocksByIndex.values()) {
    block.classList.remove('ocr-merge-selected');
    block.removeAttribute('aria-pressed');
  }
  editor.mergeSelection = undefined;
  viewport.classList.remove('merging-ocr');
  editorStatus();
  updateEditorControls();
}

function mergeBlocks() {
  if (editor.saving) return;
  if (!editor.mergeSelection) {
    if (editor.drawing) toggleOcrDrawing();
    cancelBlockMove();
    hideOcrTools();
    editor.mergeSelection = new Set();
    viewport.classList.add('merging-ocr');
    for (const block of ocrBlocksByIndex.values()) markMergeBlock(block, false);
    editorStatus('Выберите две или больше рамок. M объединяет, Esc отменяет.');
    updateEditorControls();
    return;
  }

  const selected = editor.mergeSelection;
  if (selected.size < 2) return;

  const indices = [...selected].sort((first, second) => first - second);
  const first = indices[0];
  const bbox = [...editor.blocks[first].bbox];
  const texts = [];
  for (const index of indices) {
    const { bbox: [left, top, right, bottom], text } = editor.blocks[index];
    bbox[0] = Math.min(bbox[0], left);
    bbox[1] = Math.min(bbox[1], top);
    bbox[2] = Math.max(bbox[2], right);
    bbox[3] = Math.max(bbox[3], bottom);
    if (text.trim()) texts.push(text.trim());
  }

  stopMerge();
  mutateBlocks(blocks => {
    blocks[first] = { bbox, text: texts.join(' ') };
    for (const index of indices.slice(1).reverse()) blocks.splice(index, 1);
  });
}

function offsetBox([left, top, right, bottom], dx, dy) {
  const offsetX = Math.max(-left, Math.min(ocrData.width - right, dx));
  const offsetY = Math.max(-top, Math.min(ocrData.height - bottom, dy));
  return [left + offsetX, top + offsetY, right + offsetX, bottom + offsetY];
}

function resizeBox([left, top, right, bottom], dx, dy) {
  return [left, top,
    Math.max(left + 1, Math.min(ocrData.width, right + dx)),
    Math.max(top + 1, Math.min(ocrData.height, bottom + dy))];
}

function startBlockMove(event, block, resize) {
  for (const animation of sheet.getAnimations()) animation.finish();
  const index = Number(block.dataset.ocrIndex);
  const { width, height } = sheet.getBoundingClientRect();
  blockMove = {
    id: event.pointerId, x: event.clientX, y: event.clientY,
    index, block, width, height, bbox: editor.blocks[index].bbox,
    moved: false, resize,
  };
  viewport.setPointerCapture(blockMove.id);
}

function updateBlockMove(event) {
  const move = blockMove;
  const dx = event.clientX - move.x;
  const dy = event.clientY - move.y;
  if (!move.moved) {
    if (Math.hypot(dx, dy) < dragThreshold) return move.bbox;
    move.moved = true;
    hideOcrTools();
    move.block.classList.add('moving-ocr-box');
  }

  const changeBox = move.resize ? resizeBox : offsetBox;
  const bbox = changeBox(move.bbox,
    Math.round(dx * ocrData.width / move.width),
    Math.round(dy * ocrData.height / move.height));
  placeOcrBox(move.block, bbox, ocrData.width, ocrData.height);
  return bbox;
}

function cancelBlockMove() {
  if (!blockMove) return;
  const { id, block, moved, bbox } = blockMove;
  blockMove = undefined;
  if (moved) {
    block.classList.remove('moving-ocr-box');
    placeOcrBox(block, bbox, ocrData.width, ocrData.height);
  }
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
}

function finishBlockMove(event) {
  const bbox = updateBlockMove(event);
  const { block, index, moved, resize, bbox: original } = blockMove;
  cancelBlockMove();

  if (!moved) {
    if (!resize && textBlockAt(event.clientX, event.clientY) === block) editBlock(index);
  } else if (bbox.some((coordinate, axis) => coordinate !== original[axis])) {
    mutateBlocks(blocks => { blocks[index] = { ...blocks[index], bbox }; });
  }
}

function ocrPoint(clientX, clientY) {
  const { left, top, width, height } = sheet.getBoundingClientRect();
  return [
    Math.round(Math.max(0, Math.min(1, (clientX - left) / width)) * ocrData.width),
    Math.round(Math.max(0, Math.min(1, (clientY - top) / height)) * ocrData.height),
  ];
}

function startRectangle(event) {
  const { left, top, right, bottom } = sheet.getBoundingClientRect();
  if (rectangle || event.clientX < left || event.clientX > right ||
      event.clientY < top || event.clientY > bottom) return false;
  const element = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  element.classList.add('ocr-new-box');
  element.innerHTML = '<rect width="100%" height="100%" vector-effect="non-scaling-stroke"/>';
  rectangle = {
    id: event.pointerId, x: event.clientX, y: event.clientY, element,
    start: ocrPoint(event.clientX, event.clientY),
  };
  textLayer.append(element);
  updateRectangle(event);
  viewport.setPointerCapture(rectangle.id);
  return true;
}

function updateRectangle(event) {
  const [a, b] = rectangle.start;
  const [c, d] = ocrPoint(event.clientX, event.clientY);
  const bbox = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  placeOcrBox(rectangle.element, bbox, ocrData.width, ocrData.height);
  return bbox;
}

function cancelRectangle() {
  if (!rectangle) return;
  const { id, element } = rectangle;
  rectangle = undefined;
  if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
  element.remove();
}

function showOcrTools(block) {
  clearTimeout(hoverTimer);
  const index = Number(block.dataset.ocrIndex);
  if (hoverIndex === index) return;
  hoverIndex = index;
  const { text, bbox: [left, top, right, bottom] } = editor.blocks[index];
  ocrHoverText.hidden = editor.preview;
  ocrHoverText.textContent = text;
  ocrOriginal.hidden = !editor.preview;
  if (editor.preview) {
    const crop = ocrOriginal.firstElementChild;
    if (crop.src !== image.src) crop.src = image.src;
    const ratio = (right - left) / ocrData.width * image.naturalWidth /
      ((bottom - top) / ocrData.height * image.naturalHeight);
    ocrOriginal.style.aspectRatio = ratio;
    ocrOriginal.style.setProperty('--ocr-crop-ratio', ratio);
    crop.style.width = `${ocrData.width / (right - left) * 100}%`;
    crop.style.height = `${ocrData.height / (bottom - top) * 100}%`;
    crop.style.left = `${-left / (right - left) * 100}%`;
    crop.style.top = `${-top / (bottom - top) * 100}%`;
  }
  ocrTools.hidden = false;
  positionOcrTools(block);
}

function positionOcrTools(block = ocrBlocksByIndex.get(String(hoverIndex))) {
  if (ocrTools.hidden || !block) return;
  const bounds = viewport.getBoundingClientRect();
  const anchor = block.getBoundingClientRect();
  const height = ocrTools.offsetHeight;
  const width = ocrTools.offsetWidth;
  const left = (anchor.left + anchor.right - width) / 2 - bounds.left;
  const below = anchor.bottom - bounds.top + 4;
  const top = below + height <= bounds.height - 8 ? below : anchor.top - bounds.top - height - 4;
  ocrTools.style.left = `${Math.max(8, Math.min(bounds.width - width - 8, left))}px`;
  ocrTools.style.top = `${Math.max(8, Math.min(bounds.height - height - 8, top))}px`;
}

function scheduleHideOcrTools() {
  if (hoverIndex === undefined || ocrTools.contains(document.activeElement)) return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(hideOcrTools, 240);
}

function hideOcrTools() {
  clearTimeout(hoverTimer);
  hoverIndex = undefined;
  ocrTools.hidden = true;
}

function editBlock(index, bbox) {
  if (!editor || editor.saving || ocrDialog.open || index === undefined || (editor.drawing && index !== null)) return;
  const original = index === null ? '' : editor.blocks[index].text;
  textDraft = { index, bbox, original };
  ocrInput.value = original;
  ocrInput.setCustomValidity('');
  hideOcrTools();
  ocrDialog.showModal();
  ocrInput.focus();
  ocrInput.select();
}

async function saveOcr() {
  if (blockMove || !editor?.dirty || editor.saving || editor.mergeSelection) return;
  const id = selection.id;
  editor.saving = true;
  cancelRectangle();
  hideOcrTools();
  updateEditorControls();
  syncUnloadWarning();
  editorStatus('Сохранение…');
  try {
    const response = await fetch(`ocr/${encodeURIComponent(id)}.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocks: editor.blocks, revision: ocrData.revision }),
    });
    if (!response.ok) {
      if (response.status === 409) {
        editorStatus('Конфликт: OCR уже изменён на сервере. Ваши изменения остались в редакторе.');
      } else if (response.status === 400) {
        editorStatus('Сервер не принял данные OCR. Проверьте текст и рамки.');
      } else if (response.status === 403) {
        editorStatus('Сервер запретил сохранение. При локальном запуске откройте редактор через localhost.');
      } else {
        editorStatus(`Не удалось сохранить OCR (HTTP ${response.status}).`);
      }
      return;
    }
    const data = await response.json();
    if (typeof data.revision !== 'string' || !Array.isArray(data.blocks) ||
        data.width !== 10000 || data.height !== 10000) throw new Error('Invalid OCR response');
    ocrData = data;
    editor.blocks = structuredClone(data.blocks);
    editor.dirty = false;
    renderEditor();
    editorStatus('Изменения сохранены.');

    updateOcrDot(selection.logicalId, data.status);
    invalidateSearch();
  } catch {
    editorStatus('Не удалось подтвердить сохранение OCR. Ваши изменения остались в редакторе.');
  } finally {
    editor.saving = false;
    updateEditorControls();
    syncUnloadWarning();
  }
}

async function toggleEditor() {
  if (blockMove) return;
  if (!editor) {
    startEditor(false);
    return;
  }
  if (editor.saving || editor.mergeSelection) return;

  const activeEditor = editor;
  const hadFocus = editorHasFocus();
  if (editor.dirty) await saveOcr();
  if (editor === activeEditor && !editor.dirty) {
    exitEditor(editorHasFocus() || (hadFocus && document.activeElement === document.body));
  }
}

function duplicateBlock() {
  if (!editor || editor.saving || editor.drawing || blockMove || hoverIndex === undefined) return;
  const { bbox, text } = editor.blocks[hoverIndex];
  const { width, height } = sheet.getBoundingClientRect();
  const stepX = Math.max(1, Math.round(12 * ocrData.width / width));
  const stepY = Math.max(1, Math.round(12 * ocrData.height / height));
  const copy = offsetBox(bbox,
    bbox[2] < ocrData.width ? stepX : -stepX,
    bbox[3] < ocrData.height ? stepY : -stepY);

  mutateBlocks(blocks => blocks.push({ bbox: copy, text }));
  ocrBlocksByIndex.get(String(editor.blocks.length - 1))?.focus({ preventScroll: true });
}

function deleteBlock() {
  if (!editor || editor.saving || hoverIndex === undefined || !confirm('Удалить рамку OCR?')) return;
  mutateBlocks(blocks => blocks.splice(hoverIndex, 1));
  ocrDraw.focus();
}

function submitBlock(event) {
  event.preventDefault();
  const { index, bbox } = textDraft;
  const text = ocrInput.value;
  if (!text.trim()) {
    ocrInput.setCustomValidity('Введите текст OCR.');
    ocrInput.reportValidity();
    return;
  }
  ocrDialog.close();
  if (index !== null && text === editor.blocks[index].text) return;
  mutateBlocks(blocks => {
    if (index === null) blocks.push({ bbox, text });
    else blocks[index] = { ...blocks[index], text };
  });
}

function onEditorKey(event) {
  if (ocrDialog.open || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      event.target.closest('input, textarea, select, [contenteditable]')) return;

  const key = event.key.toLowerCase();

  if (event.code === 'KeyE' || key === 'e') {
    if (editor || !editOcr.disabled) {
      event.preventDefault();
      if (!event.repeat) toggleEditor();
    }
    return;
  }

  if (!editor) return;
  if (event.key === 'Escape') {
    if (blockMove) cancelBlockMove();
    else if (editor.mergeSelection) stopMerge();
    else if (rectangle || editor.drawing) toggleOcrDrawing();
    else if (!event.repeat && canLeaveEditor()) exitEditor(editorHasFocus());
    return;
  }
  if (!event.shiftKey && (event.code === 'KeyS' || key === 's')) {
    event.preventDefault();
    if (!event.repeat) saveOcr();
  } else if (event.code === 'KeyR' || key === 'r') {
    event.preventDefault();
    if (!event.repeat) toggleOcrPreview();
  } else if (event.code === 'KeyM' || key === 'm') {
    event.preventDefault();
    if (!event.repeat) mergeBlocks();
  } else if (event.code === 'KeyC' || key === 'c') {
    event.preventDefault();
    if (!event.repeat) toggleOcrDrawing();
  }
}

function initOcrEditor() {
  editOcr.addEventListener('click', () => startEditor());
  ocrPreview.addEventListener('click', toggleOcrPreview);
  ocrDraw.addEventListener('click', toggleOcrDrawing);
  ocrMerge.addEventListener('click', mergeBlocks);
  ocrSave.addEventListener('click', saveOcr);
  ocrExit.addEventListener('click', () => { if (canLeaveEditor()) exitEditor(); });
  viewport.addEventListener('pointerleave', scheduleHideOcrTools);
  ocrTools.addEventListener('pointerenter', () => clearTimeout(hoverTimer));
  ocrTools.addEventListener('pointerleave', scheduleHideOcrTools);
  ocrTools.addEventListener('focusin', () => clearTimeout(hoverTimer));
  ocrTools.addEventListener('focusout', () => queueMicrotask(scheduleHideOcrTools));
  document.querySelector('#ocr-edit-block').addEventListener('click', () => editBlock(hoverIndex));
  document.querySelector('#ocr-copy-block').addEventListener('click', duplicateBlock);
  document.querySelector('#ocr-delete-block').addEventListener('click', deleteBlock);
  const form = document.querySelector('#ocr-form');
  form.addEventListener('submit', submitBlock);
  ocrInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;

    event.preventDefault();
    if (!event.repeat) form.requestSubmit();
  });
  ocrInput.addEventListener('input', () => {
    ocrInput.setCustomValidity('');
    syncUnloadWarning();
  });
  document.querySelector('#ocr-cancel').addEventListener('click', () => ocrDialog.close());
  ocrDialog.addEventListener('close', () => {
    if (ocrDialog.open) return;
    const index = textDraft?.index;
    textDraft = undefined;
    syncUnloadWarning();
    if (editor && !ocrDialog.open) {
      const target = ocrBlocksByIndex.get(String(index)) ?? ocrDraw;
      target.focus({ preventScroll: true });
    }
  });
  document.addEventListener('keydown', onEditorKey);
}

// Startup

initCatalog();
initNavigation();
initSearch();
initViewport();
initOcrLayer();
initOcrEditor();

try {
  const response = await fetch('catalog.json');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  indexSchematics(await response.json());

  if (variantsById.size) {
    restoreView();
    saveView(true);
  } else {
    showStatus('В каталоге нет схем.');
  }
} catch {
  showStatus('Не удалось загрузить каталог схем.');
}
