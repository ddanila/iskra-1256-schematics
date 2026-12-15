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
import re
import struct
import zlib
from argparse import ArgumentParser
from collections import defaultdict
from contextlib import asynccontextmanager
from functools import cache, lru_cache, partial
from hashlib import blake2s
from mimetypes import guess_type
from pathlib import Path
from unicodedata import normalize as unicode_normalize

import uvicorn
from jinja2 import Environment, FileSystemLoader, select_autoescape
from rapidfuzz import process
from rapidfuzz.distance import DamerauLevenshtein
from starlette.applications import Starlette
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
    "П7": "П7",
    "П8": "П8",
    "П9": "П9",
    "П10": "П10",
    "П11 (БИ ввода-вывода)": "П11, Интерфейс ввода-вывода",
    "П12 (БИ КНМЛ)": "П12, Интерфейс КНМЛ",
    "Блок памяти 015-93": "Искра 015-93, Блок памяти",
    "БИФ 015-30": "Искра 015-30, БИФ",
    "БИФ 015-82": "Искра 015-82, БИФ",
    "АЦП (БИФ 015-11)": "Искра 015-11, АЦП",
    "Графопостроитель (БИФ 015-12)": "Искра 015-12, Графопостроитель",
    "Субблок аналоговый (015-12)": "Искра 015-12, Субблок аналоговый",
    "Субблок управления (015-10)": "Искра 015-10, Субблок управления",
    "Клавиатура (Устройство клавишное)": "Искра 007-30, Клавиатура",
    "Устройство печатающее (001-41)": "Искра 001-41, Устройство печатающее",
    "Блок печати 001-41": "Искра 001-41, Блок печати",
    "Блок питания": "Блок питания",
    "Терминал (БОСГИ)": "БОСГИ, Терминал",
    "Мафон": "Искра 005-33, Мафон",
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


def _read_exact(stream, size):
    data = stream.read(size)
    if len(data) != size:
        raise ValueError("truncated JPEG header")
    return data


def _read_payload(stream):
    if _read_exact(stream, 2) != b"\xff\xd8":
        raise ValueError("missing JPEG SOI")

    parts = {}
    container = None
    total_size = 0

    while True:
        if _read_exact(stream, 1) != b"\xff":
            raise ValueError("expected JPEG marker")
        marker = _read_exact(stream, 1)[0]
        while marker == 0xFF:  # Markers may be preceded by fill bytes.
            marker = _read_exact(stream, 1)[0]

        if marker in (0xDA, 0xD9):  # SOS or EOI; never scan image data.
            break
        if marker == 0x01:  # TEM has no length field.
            continue
        if marker < 0xC0 or 0xD0 <= marker <= 0xD8:
            raise ValueError("invalid JPEG header marker")

        length = int.from_bytes(_read_exact(stream, 2), "big")
        if length < 2:
            raise ValueError("invalid JPEG segment length")
        segment = _read_exact(stream, length - 2)
        if marker != 0xEF or not segment.startswith(_MAGIC):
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


def _parse_blocks(payload):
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

    result = []
    for block in blocks:
        if not isinstance(block, list) or len(block) != 5:
            raise ValueError("invalid OCR block")
        x0, y0, x1, y1, text = block
        bbox = block[:4]
        if (
            any(type(coord) is not int for coord in bbox)
            or not (0 <= x0 < x1 <= 10000 and 0 <= y0 < y1 <= 10000)
            or not isinstance(text, str)
        ):
            raise ValueError("invalid OCR block bounds or text")
        text.encode("utf-8")
        result.append({"text": text, "bbox": bbox})
    return result


def read_blocks(path):
    """Return OCR blocks in index order, or [] if absent, unreadable, or invalid.

    Reject the entire document on any malformed block rather than shifting indices.
    Bounding boxes are kept in the original 0..10000 coordinate space.
    """
    try:
        with open(path, "rb") as stream:
            payload = _read_payload(stream)
        return [] if payload is None else _parse_blocks(payload)
    except (OSError, ValueError, RecursionError, zlib.error):
        return []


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


def viewer_page(request):
    query = normalize(request.query_params.get("q", "")[:MAX_QUERY_LENGTH])
    matches, highlights = search(query)

    filename = request.query_params.get("file")
    current = ids_by_path.get(filename) or ids_by_filename.get(filename)
    current_logical = logical_by_id.get(current)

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


def ocr_data(request):
    key = request.path_params["key"]
    if key not in paths:
        raise HTTPException(404)
    return JSONResponse({"width": 10000, "height": 10000, "blocks": ocr_blocks(key)})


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
    Route("/ocr/{key}.json", ocr_data),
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
