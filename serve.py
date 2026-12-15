# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "starlette==1.0.0",
#   "uvicorn==0.44.0",
#   "werkzeug==3.1.9",
#   "rapidfuzz==3.14.3",
#   "jinja2==3.1.6",
# ]
# ///

import json
import os
import re
import struct
import zlib
from argparse import ArgumentParser
from collections import defaultdict
from contextlib import asynccontextmanager
from functools import cache, lru_cache, partial
from hashlib import blake2s
from ipaddress import ip_address
from mimetypes import guess_type
from pathlib import Path
from shutil import copyfileobj
from stat import S_IMODE
from tempfile import NamedTemporaryFile
from threading import Lock
from unicodedata import normalize as unicode_normalize
from urllib.parse import urlsplit

import uvicorn
from jinja2 import Environment, FileSystemLoader, select_autoescape
from rapidfuzz import process
from rapidfuzz.distance import DamerauLevenshtein
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.middleware.gzip import GZipMiddleware
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.staticfiles import StaticFiles
from starlette.templating import Jinja2Templates
from werkzeug.http import parse_accept_header


ROOT = Path(__file__).resolve().parent
SCHEMATIC = ROOT / "schematic"


# =============================================================================
# Schematic catalog
# =============================================================================

GROUP_TITLES = {
    "Бэкплейн": "Бэкплейн",
    "П1 (Блок накопителя ОЗУП)": "П1, ОЗУ",
    "П2 (Блок интерфейсный ОЗУ)": "П2, Интерфейс ОЗУ",
    "П3 (Блок операционный)": "П3, Блок операционный",
    "П4 (Блок управления №1)": "П4, Блок управления №1",
    "П5 (Блок управления №2)": "П5, Блок управления №2",
    "П6 (Блок интерфейсный ПЗУ)": "П6, Интерфейс ПЗУ",
    "П7": "П7 - П10",
    "П8": "П8",
    "П9": "П9",
    "П10": "П10",
    "П11 (БИ ввода-вывода)": "П11, Интерфейс ввода-вывода",
    "П12 (БИ КНМЛ)": "П12, Интерфейс КНМЛ",
    "Блок памяти (015-93)": "Блок памяти, Искра 015-93",
    "Искра 015-30": "БИФ, Искра 015-30",
    "Искра 015-82": "БИФ, Искра 015-82",
    "АЦП (БИФ 015-11)": "АЦП, Искра 015-11",
    "Графопостроитель (015-12)": "Графопостроитель, Искра 015-12",
    "Субблок аналоговый (015-12)": "Субблок аналоговый, Искра 015-12",
    "Субблок управления (015-10)": "Субблок управления, Искра 015-10",
    "Клавиатура (Устройство клавишное)": "Клавиатура, Искра 007-30",
    "Устройство печатающее (001-41)": "Устройство печатающее, Искра 001-41",
    "Блок печати (001-41)": "Блок печати, Искра 001-41",
    "Терминал (БОСГИ)": "Терминал, БОСГИ",
    "Мафон (005-33)": "Мафон, Искра 005-33",
    "Блок питания": "Блок питания",
}

VARIANT = re.compile(r"\s+\((\d+)\)$")
PARTS = re.compile(r"^перечень элементов\b", re.IGNORECASE)
DRAWING = re.compile(r"\d+(?:\.\d+){2,}")
SHEET = re.compile(r"\bлист\s*(\d+)", re.IGNORECASE)
REVISION = re.compile(r"Ревизия\s+(\d+)")


def sheet_order(name):
    drawing = DRAWING.search(name)
    sheet = SHEET.search(name)
    kind = re.search(r"\s(Э[2346З]|СБ|М9)\b", name)
    code = kind[1].replace("З", "3") if kind else ""
    overview = not drawing or code == "Э2" or name.startswith("5.104.144 ")

    return (
        not overview,
        tuple(map(int, drawing[0].split("."))) if drawing else (),
        0 if code == "Э3" else 1,
        int(sheet[1]) if sheet else 0,
        name.casefold(),
    )


def ordered_stems(stems):
    sheets = sorted(
        (name for name in stems if not PARTS.match(name)),
        key=sheet_order,
    )
    tables = sorted(name for name in stems if PARTS.match(name))

    order = []
    for index, name in enumerate(sheets):
        order.append(name)
        drawing = DRAWING.search(name)
        if not drawing or any(drawing[0] in later for later in sheets[index + 1:]):
            continue

        for table in tables[:]:
            if drawing[0] in DRAWING.findall(table):
                order.append(table)
                tables.remove(table)

    return order + tables


def read_catalog(root):
    groups = {}
    section_info = {}
    paths = {}
    variants = {}
    labels = {}

    for directory, title in GROUP_TITLES.items():
        folder = root / directory
        if not folder.is_dir():
            continue

        revisions = sorted(
            (child for child in folder.iterdir() if child.is_dir() and REVISION.fullmatch(child.name)),
            key=lambda child: int(REVISION.fullmatch(child.name)[1]),
        )

        for section in [folder, *revisions]:
            by_stem = {}
            for path in section.iterdir():
                if not path.is_file() or path.suffix.casefold() not in {".jpg", ".jpeg"}:
                    continue
                relative = path.relative_to(root).as_posix()
                match = VARIANT.search(path.stem)
                label = VARIANT.sub("", path.stem)
                number = int(match[1]) if match else 0
                key = blake2s(relative.encode(), digest_size=12).hexdigest()
                by_stem.setdefault(label, []).append((number, relative, key))

            if not by_stem:
                continue

            section_id = section.relative_to(root).as_posix()
            section_info[section_id] = {
                "title": title,
                "revision": section.name if section != folder else "",
            }
            groups[section_id] = []

            for label in ordered_stems(by_stem):
                entries = sorted(by_stem[label])
                logical_id = entries[0][2]
                labels[logical_id] = label
                variants[logical_id] = [key for _, _, key in entries]
                paths.update((key, relative) for _, relative, key in entries)
                groups[section_id].extend(variants[logical_id])

    return groups, section_info, paths, variants, labels


groups, section_info, paths, variants_by_id, labels = read_catalog(SCHEMATIC)
catalog = {
    "pathsById": paths,
    "variantsById": variants_by_id,
    "labelsById": labels,
}

filenames = {key: Path(path).name for key, path in paths.items()}
logical_by_id = {
    key: logical
    for logical, variants in variants_by_id.items()
    for key in variants
}
ids_by_path = {path: key for key, path in paths.items()}

filename_ids = defaultdict(list)
for key, name in filenames.items():
    filename_ids[name].append(key)
ids_by_filename = {name: ids[0] for name, ids in filename_ids.items() if len(ids) == 1}


# =============================================================================
# Embedded JPEG OCR
# =============================================================================

_MAGIC = b"ISKRAOCR"
_PART_HEADER = struct.Struct(">8sBBHH")
_LIMIT = 16 * 1024 * 1024
_OCR_SCALE = 10000
_OCR_LOCK = Lock()


def _read_exact(stream, size):
    data = stream.read(size)
    if len(data) != size:
        raise ValueError("truncated JPEG header")
    return data


def _jpeg_header(stream):
    if _read_exact(stream, 2) != b"\xff\xd8":
        raise ValueError("missing JPEG SOI")

    while True:
        start = stream.tell()
        if _read_exact(stream, 1) != b"\xff":
            raise ValueError("expected JPEG marker")
        marker = _read_exact(stream, 1)[0]
        while marker == 0xFF:  # Markers may be preceded by fill bytes.
            marker = _read_exact(stream, 1)[0]

        if marker in (0xDA, 0xD9):  # SOS or EOI; never scan image data.
            stream.seek(start)
            return
        if marker == 0x01:  # TEM has no length field.
            yield marker, b"", start, stream.tell()
            continue
        if marker < 0xC0 or 0xD0 <= marker <= 0xD8:
            raise ValueError("invalid JPEG header marker")

        length = int.from_bytes(_read_exact(stream, 2), "big")
        if length < 2:
            raise ValueError("invalid JPEG segment length")
        segment = _read_exact(stream, length - 2)
        yield marker, segment, start, stream.tell()


def _is_ocr_segment(marker, segment):
    return marker == 0xEF and segment.startswith(_MAGIC)


def _read_payload(stream):
    parts = {}
    container = None
    total_size = 0

    for marker, segment, _, _ in _jpeg_header(stream):
        if not _is_ocr_segment(marker, segment):
            continue

        if len(segment) < _PART_HEADER.size:
            raise ValueError("truncated OCR part header")
        _, version, codec, index, count = _PART_HEADER.unpack_from(segment)
        if version != 1 or codec not in (0, 1) or index >= count:
            raise ValueError("invalid OCR part header")

        key = (version, codec, count)
        if container is None:
            container = key
        if key != container or index in parts:
            raise ValueError("inconsistent OCR parts")

        part_data = segment[_PART_HEADER.size:]
        total_size += len(part_data)
        if total_size > _LIMIT:
            raise ValueError("OCR stream exceeds size limit")

        parts[index] = part_data

    if container is None:
        return None

    _, codec, count = container
    if len(parts) != count:
        raise ValueError("missing OCR parts")

    payload = b"".join(parts[index] for index in range(count))
    if codec == 0:
        return payload

    decoder = zlib.decompressobj()
    # Request one extra byte to detect overflow without expanding a large stream.
    data = decoder.decompress(payload, _LIMIT + 1)
    if len(data) > _LIMIT or not decoder.eof or decoder.unused_data:
        raise ValueError("invalid or oversized OCR zlib stream")
    return data


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON key")
    return result


def _invalid_constant(token):
    raise ValueError(f"invalid JSON constant: {token}")


def _parse_ocr_document(payload):
    data = json.loads(
        payload.decode("utf-8"),
        object_pairs_hook=_unique_object,
        parse_constant=_invalid_constant,
    )
    if not isinstance(data, dict) or type(data.get("v")) is not int or data["v"] != 1:
        raise ValueError("invalid OCR document version")

    blocks = data.get("b")
    designators = data.get("d")
    notes = data.get("n")

    if not isinstance(designators, dict) or any(
        not isinstance(value, list)
        or len(value) not in (1, 2)
        or not all(isinstance(item, str) for item in value)
        for value in designators.values()
    ):
        raise ValueError("invalid OCR designators")
    if not isinstance(notes, list) or not all(isinstance(note, str) for note in notes):
        raise ValueError("invalid OCR notes")
    if not isinstance(blocks, list):
        raise ValueError("invalid OCR block list")

    for block in blocks:
        if not isinstance(block, list) or len(block) != 5:
            raise ValueError("invalid OCR block")
        _validate_ocr_block(block[:4], block[4])

    return data


def _validate_ocr_block(bbox, text):
    if (
        not isinstance(text, str)
        or not isinstance(bbox, list)
        or len(bbox) != 4
        or any(type(coord) is not int for coord in bbox)
    ):
        raise ValueError("invalid OCR block bounds or text")

    left, top, right, bottom = bbox
    if not (0 <= left < right <= _OCR_SCALE and 0 <= top < bottom <= _OCR_SCALE):
        raise ValueError("invalid OCR block bounds")

    text.encode("utf-8")


def _document_blocks(document):
    return [{"text": block[4], "bbox": block[:4]} for block in document["b"]]


def read_blocks(path):
    """Return OCR blocks in index order, or [] if absent, unreadable, or invalid.

    Reject the entire document on any malformed block rather than shifting indices.
    Bounding boxes are kept in the original 0..10000 coordinate space.
    """
    try:
        return _read_ocr_blocks(path)
    except (OSError, ValueError, RecursionError, zlib.error):
        return []


def _read_ocr_document(path):
    with open(path, "rb") as stream:
        payload = _read_payload(stream)
    return None if payload is None else _parse_ocr_document(payload)


def _read_ocr_blocks(path):
    document = _read_ocr_document(path)
    return _document_blocks(document) if document is not None else []


def _file_revision(stat):
    return f"{stat.st_dev:x}-{stat.st_ino:x}-{stat.st_size:x}-{stat.st_mtime_ns:x}-{stat.st_ctime_ns:x}"


def _ocr_segments(document):
    payload = json.dumps(
        document,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")
    if len(payload) > _LIMIT:
        raise ValueError("OCR document exceeds size limit")

    compressed = zlib.compress(payload)
    codec = int(len(compressed) < len(payload))
    if codec:
        payload = compressed

    part_size = 65535 - 2 - _PART_HEADER.size
    count = (len(payload) + part_size - 1) // part_size

    for index in range(count):
        part = payload[index * part_size:(index + 1) * part_size]
        segment = _PART_HEADER.pack(_MAGIC, 1, codec, index, count) + part
        yield b"\xff\xef" + (len(segment) + 2).to_bytes(2, "big") + segment


class OCRConflict(Exception):
    pass


def write_ocr(path, blocks, expected_revision):
    temporary = None
    try:
        with path.open("rb") as source:
            original = os.fstat(source.fileno())
            if _file_revision(original) != expected_revision:
                raise OCRConflict

            payload = _read_payload(source)
            document = {"v": 1, "d": {}, "n": []} if payload is None else _parse_ocr_document(payload)
            document["b"] = blocks
            segments = list(_ocr_segments(document))

            with NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as output:
                temporary = Path(output.name)
                source.seek(0)
                output.write(_read_exact(source, 2))
                source.seek(0)

                for marker, segment, start, end in _jpeg_header(source):
                    if not _is_ocr_segment(marker, segment):
                        source.seek(start)
                        output.write(_read_exact(source, end - start))

                output.writelines(segments)
                # The source is at the start of the image data. Copy it without re-encoding.
                copyfileobj(source, output)

                os.fchmod(output.fileno(), S_IMODE(original.st_mode))
                output.flush()
                os.fsync(output.fileno())

        if _file_revision(path.stat()) != expected_revision:
            raise OCRConflict

        temporary.replace(path)
        return _file_revision(path.stat())
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


# =============================================================================
# OCR indexing and search
# =============================================================================

SEARCH_TYPOS = {"оуз": "озу", "рев": "ревизия"}
OCR_DECORATIONS = str.maketrans("", "", "\u0304\u0305\u0332\u0333\u033f\u203e\u00af\ufe24\ufe25\ufe26")

board_code = re.compile(r"^[пp]\s*([0-9]+)(?!\w)(?:,\s*)?")
boards = defaultdict(list)
for section_id, info in section_info.items():
    if board := board_code.match(info["title"].casefold()):
        boards[board[1]].append(section_id)
word_pattern = re.compile(r"\w+")


def normalize(text):
    text = unicode_normalize("NFC", text.translate(OCR_DECORATIONS))
    return " ".join(text.casefold().replace("ё", "е").split())


@cache
def ocr_blocks(key):
    return read_blocks(SCHEMATIC / paths[key])


normalized_titles = {
    section: board_code.sub(
        lambda match: f"п{match[1]} ", normalize(f'{info["title"]} {info["revision"]}'), count=1
    ).strip()
    for section, info in section_info.items()
}
normalized_filenames = {key: normalize(filename) for key, filename in filenames.items()}


@cache
def search_index():
    ocr_texts = {
        key: {index: normalize(block["text"]) for index, block in enumerate(ocr_blocks(key))}
        for key in filenames
    }

    # Group titles and combined sheet text for fast substring checks across the catalog.
    texts = normalized_titles | {
        key: " ".join([filename, *ocr_texts[key].values()])
        for key, filename in normalized_filenames.items()
    }

    # Length -> word -> documents. Skip lengths outside the allowed edit distance.
    words_by_length = defaultdict(lambda: defaultdict(set))
    for document, text in texts.items():
        for word in set(word_pattern.findall(text)):
            if word.isalpha():
                words_by_length[len(word)][word].add(document)

    # Sheet ID -> word -> original OCR block indices, for highlighting without retokenizing.
    ocr_word_blocks = {}
    for key, blocks in ocr_texts.items():
        postings = defaultdict(list)
        for index, text in blocks.items():
            for word in set(word_pattern.findall(text)):
                if word.isalpha():
                    postings[word].append(index)
        ocr_word_blocks[key] = postings

    return ocr_texts, texts, words_by_length, ocr_word_blocks


@lru_cache(maxsize=256)
def literal_pattern(text):
    last_token = text.rsplit(maxsplit=1)[-1]
    start_boundary = r"(?<!\w)"
    end_boundary = r"(?!\w)"
    suffix = ""

    # Only the last word can be unfinished: "шина восп" matches "шина воспр 1".
    if len(last_token) >= 3 and last_token.isalpha():
        end_boundary = ""
    elif re.fullmatch(r"[0-9]+(?:\.[0-9]+)+", last_token):
        # A dotted number can gain digits (5.03 -> 5.032), but cannot start inside 3.5.032.
        suffix = r"[0-9]*"
        if last_token == text:
            start_boundary += r"(?<!\d\.)"

    # Keep both boundaries for other tokens so D1 does not match D10.
    return re.compile(f"{start_boundary}{re.escape(text)}{suffix}{end_boundary}")


@lru_cache(maxsize=256)
def term_matches(term):
    _, texts, words_by_length, _ = search_index()

    # Match from a token boundary; keep identifiers such as D1 exact.
    pattern = literal_pattern(term)
    matches = {document for document, text in texts.items() if term in text and pattern.search(text)}
    similar_words = set()

    # Only fall back to typos when no literal match exists in the catalog.
    if not matches and term.isalpha() and len(term) >= 4:
        distance = 1 if len(term) < 8 else 2

        # A word outside this length range needs more edits than we allow.
        for length in range(len(term) - distance, len(term) + distance + 1):
            words = words_by_length.get(length, {})
            similar = process.extract_iter(
                term,
                words.keys(),
                scorer=DamerauLevenshtein.distance,
                score_cutoff=distance,
            )
            # Keep both the documents for results and the words for OCR highlights.
            for word, _, _ in similar:
                similar_words.add(word)
                matches.update(words[word])

    return matches, similar_words


def matching_blocks(key, term, similar_words):
    ocr_texts, _, _, ocr_word_blocks = search_index()
    if similar_words:
        postings = ocr_word_blocks[key]
        return {index for word in similar_words for index in postings.get(word, ())}

    pattern = literal_pattern(term)
    return {index for index, text in ocr_texts[key].items() if term in text and pattern.search(text)}


def phrase_matches(phrase):
    ocr_texts, texts, _, _ = search_index()
    pattern = literal_pattern(phrase)
    titles = {title for title, text in normalized_titles.items() if pattern.search(text)}
    blocks = {
        key: {index for index, text in ocr_texts[key].items() if pattern.search(text)}
        for key, text in texts.items()
        if key in ocr_texts and phrase in text
    }
    files = {key for key, indices in blocks.items() if indices}
    files.update(key for key, text in normalized_filenames.items() if pattern.search(text))
    return titles, files, blocks


def canonical_alternative(alternative):
    alternative = board_code.sub(lambda match: f"п{match[1]} ", alternative.strip(), count=1)
    return " ".join(SEARCH_TYPOS.get(term, term) for term in alternative.split())


@lru_cache(maxsize=128)
def search(query):
    # An empty query shows the full catalog without highlights.
    if not query:
        return groups, {}

    results = defaultdict(set)
    highlights = defaultdict(set)

    # Combine results from alternatives such as "БОСГИ|ПЗУ" without duplicates.
    for alternative in dict.fromkeys(map(canonical_alternative, query.split("|"))):
        if not alternative:
            continue

        # A standalone board code selects only that group, regardless of OCR text.
        board = board_code.fullmatch(alternative)
        if board:
            for section in boards[board[1]]:
                results[section].update(groups[section])
            continue

        # A phrase must occur together in a title, filename, or single OCR block.
        if " " in alternative:
            titles, files, blocks = phrase_matches(alternative)
            leading_board = board_code.match(alternative)
            candidates = groups
            if leading_board:
                candidates = {section: groups[section] for section in boards[leading_board[1]]}
                revision = alternative[leading_board.end():].strip()
                titles.update(
                    section for section in candidates
                    if revision == normalize(section_info[section]["revision"])
                )

            for title, ids in candidates.items():
                matched_ids = [key for key in ids if title in titles or key in files]
                results[title].update(matched_ids)
                for key in matched_ids:
                    highlights[key].update(blocks.get(key, ()))
            continue

        # A single term can match approximately. A group title match includes all its sheets.
        term = alternative
        matches, similar_words = term_matches(term)
        for title, ids in groups.items():
            results[title].update(key for key in ids if title in matches or key in matches)
        # Only text on the sheet itself can produce a highlight on the image.
        for key in filenames.keys() & matches:
            highlights[key].update(matching_blocks(key, term, similar_words))

    # Restore catalog order after merging the unordered result sets.
    sections = {
        title: [key for key in ids if key in results[title]]
        for title, ids in groups.items()
        if results[title]
    }

    return sections, {key: sorted(indices) for key, indices in highlights.items() if indices}


# =============================================================================
# Viewer page
# =============================================================================

MAX_QUERY_LENGTH = 160

templates = Jinja2Templates(env=Environment(
    loader=FileSystemLoader(ROOT / "web"),
    autoescape=select_autoescape(("html", "htm", "xml", "html.j2")),
))


@cache
def variant_ocr_status(key):
    try:
        document = _read_ocr_document(SCHEMATIC / paths[key])
    except (OSError, ValueError, RecursionError, zlib.error):
        return "missing"

    if document is None:
        return "missing"

    texts = [block[4].strip() for block in document["b"]]
    if not any(texts):
        return "missing"
    notes = (note.strip() for note in document["n"])
    has_notes = any(note and not re.fullmatch(r"Непроверенные фрагменты: \d+\.", note) for note in notes)
    if any(not text or "?" in text for text in texts) or has_notes:
        return "partial"

    return ""


def schematic_ocr_status(logical_id):
    statuses = {variant_ocr_status(key) for key in variants_by_id[logical_id]}
    if statuses == {"missing"}:
        return "missing"
    return "partial" if any(statuses) else "complete"


def viewer_page(request):
    query = normalize(request.query_params.get("q", "")[:MAX_QUERY_LENGTH])
    filename = request.query_params.get("file")
    current = ids_by_path.get(filename) or ids_by_filename.get(filename)
    current_logical = logical_by_id.get(current)

    with _OCR_LOCK:
        matches, highlights = search(query)
        visible = {logical_by_id[key] for ids in matches.values() for key in ids}
        if current_logical:
            visible.add(current_logical)
        ocr_statuses = {logical: schematic_ocr_status(logical) for logical in visible}

    results = {}
    selected_variants = {}
    for section, ids in matches.items():
        candidates_by_logical = defaultdict(list)
        for key in ids:
            candidates_by_logical[logical_by_id[key]].append(key)

        results[section] = list(candidates_by_logical)

        for logical, candidates in candidates_by_logical.items():
            with_highlights = [key for key in candidates if key in highlights]
            preferred = with_highlights or candidates
            selected_variants[logical] = current if current in preferred else preferred[0]

    previous = None
    if current and current_logical not in selected_variants:
        previous = current_logical
        selected_variants[previous] = current

    return templates.TemplateResponse(
        request,
        "index.html.j2",
        {
            "results": results,
            "labels": labels,
            "section_info": section_info,
            "variants_by_id": variants_by_id,
            "selected_variants": selected_variants,
            "highlights": highlights,
            "ocr_statuses": ocr_statuses,
            "previous": previous,
            "max_query_length": MAX_QUERY_LENGTH,
        },
        headers={"Cache-Control": "no-cache"},
    )


# =============================================================================
# HTTP routes and compression
# =============================================================================

public = StaticFiles(directory=ROOT)


async def public_file(request, filename):
    return await public.get_response(filename, request.scope)


async def catalog_data(_request):
    return JSONResponse(catalog)


def ocr_response(blocks, revision, status=None):
    data = {"width": _OCR_SCALE, "height": _OCR_SCALE, "blocks": blocks, "revision": revision}
    if status is not None:
        data["status"] = status
    return JSONResponse(data, headers={"Cache-Control": "no-store"})


def ocr_data(request):
    key = request.path_params["key"]
    if key not in paths:
        raise HTTPException(404)

    path = SCHEMATIC / paths[key]
    try:
        with _OCR_LOCK:
            revision = _file_revision(path.stat())
            blocks = _read_ocr_blocks(path)
            status = schematic_ocr_status(logical_by_id[key])
            if revision != _file_revision(path.stat()):
                raise HTTPException(409)
    except FileNotFoundError:
        raise HTTPException(404) from None
    except (ValueError, RecursionError, zlib.error):
        raise HTTPException(422) from None

    return ocr_response(blocks, revision, status)


def _is_loopback(host):
    if host == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


def _can_edit_ocr(request):
    if not request.client or not _is_loopback(request.client.host):
        return False

    try:
        host = urlsplit(f"//{request.headers.get('host', '')}")
        if not host.hostname or not _is_loopback(host.hostname):
            return False

        origin = request.headers.get("origin")
        if origin is not None:
            source = urlsplit(origin)
            return source.scheme == request.url.scheme and source.netloc == host.netloc
    except ValueError:
        return False

    return True


def _save_ocr(key, data):
    if not isinstance(data, dict):
        raise ValueError("invalid OCR update")

    blocks = data.get("blocks")
    revision = data.get("revision")
    if not isinstance(blocks, list) or not isinstance(revision, str):
        raise ValueError("invalid OCR update")

    encoded_blocks = []
    for block in blocks:
        if not isinstance(block, dict):
            raise ValueError("invalid OCR block")
        bbox, text = block.get("bbox"), block.get("text")
        _validate_ocr_block(bbox, text)
        encoded_blocks.append([*bbox, text])

    root = SCHEMATIC.resolve()
    path = root / paths[key]
    if path.resolve() != path:
        raise PermissionError("not a regular catalog path")

    with _OCR_LOCK:
        revision = write_ocr(path, encoded_blocks, revision)

        # Search highlights refer to block indices, which may change after an edit.
        ocr_blocks.cache_clear()
        variant_ocr_status.cache_clear()
        search_index.cache_clear()
        term_matches.cache_clear()
        search.cache_clear()
        status = schematic_ocr_status(logical_by_id[key])

    return ocr_response(_document_blocks({"b": encoded_blocks}), revision, status)


async def update_ocr(request):
    if not _can_edit_ocr(request):
        raise HTTPException(403)

    key = request.path_params["key"]
    if key not in paths:
        raise HTTPException(404)
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(415)

    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _LIMIT:
            raise HTTPException(413)
        body.extend(chunk)

    try:
        data = json.loads(body, object_pairs_hook=_unique_object, parse_constant=_invalid_constant)
        return await run_in_threadpool(_save_ocr, key, data)
    except OCRConflict:
        raise HTTPException(409) from None
    except FileNotFoundError:
        raise HTTPException(404) from None
    except (ValueError, RecursionError, zlib.error):
        raise HTTPException(400) from None
    except OSError:
        raise HTTPException(500) from None


async def ocr_endpoint(request):
    if request.method == "PUT":
        return await update_ocr(request)
    return await run_in_threadpool(ocr_data, request)


routes = [
    Route(url, partial(public_file, filename=filename))
    for url, filename in (
        ("/index.css", "web/index.css"),
        ("/index.js", "web/index.js"),
    )
]
routes.extend([
    Route("/", viewer_page),
    Route("/index.html", viewer_page),
    Route("/catalog.json", catalog_data),
    Route("/ocr/{key}.json", ocr_endpoint, methods=["GET", "PUT"]),
])

if SCHEMATIC.is_dir():
    images = StaticFiles(directory=SCHEMATIC)

    async def schematic_image(request):
        path = request.path_params["path"]
        if path not in ids_by_path:
            raise HTTPException(404)
        return await images.get_response(path, request.scope)

    routes.append(Route("/schematic/{path:path}", schematic_image))


@asynccontextmanager
async def lifespan(_app):
    search_index()
    yield


site = Starlette(routes=routes, lifespan=lifespan)
compressed = GZipMiddleware(site, compresslevel=4)


async def app(scope, receive, send):
    if scope["type"] != "http":
        return await site(scope, receive, send)

    media_type, _ = guess_type(scope["path"])
    headers = Headers(scope=scope)
    if (media_type or "").startswith("image/") or "range" in headers:
        return await site(scope, receive, send)

    encodings = parse_accept_header(",".join(headers.getlist("accept-encoding")))
    gzip_headers = headers.mutablecopy()
    # Starlette checks for the word gzip without honoring quality values.
    gzip_headers["accept-encoding"] = "gzip" if encodings.quality("gzip") > 0 else "identity"
    await compressed({**scope, "headers": gzip_headers.raw}, receive, send)


# =============================================================================
# Command-line entry point
# =============================================================================


def main():
    parser = ArgumentParser(description="Serve the schematic viewer.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8081)
    args = parser.parse_args()

    uvicorn.run("serve:app", host=args.host, port=args.port, reload=True, reload_dirs=[ROOT])


if __name__ == "__main__":
    main()
