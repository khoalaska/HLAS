"""OCR từng trang sổ địa chính 1997 vào kho khảo sát riêng."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unicodedata

import pymupdf


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as entry:
        temp = Path(entry.name)
        try:
            json.dump(value, entry, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        except BaseException:
            entry.close()
            temp.unlink(missing_ok=True)
            raise
    temp.replace(path)


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def ocr_page(page, executable):
    zoom = min(2.2, 3000 / max(page.rect.width, page.rect.height))
    pixmap = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), colorspace=pymupdf.csGRAY)
    result = subprocess.run([str(executable), "stdin", "stdout", "-l", "vie", "--psm", "11", "tsv"],
                            input=pixmap.tobytes("png"), capture_output=True, timeout=45,
                            text=False, check=True)
    lines = {}
    for word in csv.DictReader(result.stdout.decode("utf-8").splitlines(), delimiter="\t"):
        value = word["text"].strip()
        if not value or int(word["level"]) != 5:
            continue
        key = word["block_num"], word["par_num"], word["line_num"]
        left, top, width, height = (int(word[field]) for field in ("left", "top", "width", "height"))
        lines.setdefault(key, []).append((value, left, top, left + width, top + height))
    values = []
    for words in lines.values():
        text = unicodedata.normalize("NFC", " ".join(word[0] for word in words))
        bounds = [
            min(word[1] for word in words) / pixmap.width,
            min(word[2] for word in words) / pixmap.height,
            max(word[3] for word in words) / pixmap.width,
            max(word[4] for word in words) / pixmap.height,
        ]
        values.append({"text": text[:300], "bbox": bounds})
    return values


def publish_index(output, documents):
    records = []
    for source in documents:
        root = output / "history-pages" / source["id"]
        for path in sorted(root.glob("*.json"), key=lambda item: int(item.stem)):
            page = json.loads(path.read_text(encoding="utf-8"))
            records.extend({"source": source["id"], "page": page["page"], **line} for line in page["lines"])
    save_json(output / "history.json", {"records": records})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--original", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--tesseract", type=Path, required=True)
    parser.add_argument("--batch-size", type=int, default=12)
    args = parser.parse_args()
    if not 1 <= args.batch_size <= 391:
        parser.error("Mỗi lượt xử lý từ 1 đến 391 trang.")
    original, output = args.original.resolve(strict=True), args.output.resolve()
    if output == original or original in output.parents:
        parser.error("Kho dẫn xuất phải nằm ngoài dữ liệu gốc.")
    count = 0
    documents = []
    failed = 0
    remaining = args.batch_size
    for path in sorted((original / "registers-1997").glob("*.pdf")):
        if path.resolve().parent != original / "registers-1997":
            raise ValueError("Nguồn sổ nằm ngoài thư mục đã duyệt.")
        digest = file_hash(path)
        with pymupdf.open(path) as pdf:
            documents.append({"id": digest, "label": path.name, "key": path.relative_to(original).as_posix(),
                              "kind": "PDF"})
            for index, page in enumerate(pdf, start=1):
                progress = output / "history-pages" / digest / f"{index:04}.json"
                if progress.is_file():
                    count += 1
                    continue
                if remaining <= 0:
                    break
                remaining -= 1
                try:
                    lines = ocr_page(page, args.tesseract)
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError):
                    failed += 1
                    continue
                save_json(progress, {"page": index, "lines": lines})
                count += 1
    save_json(output / "history-sources.json", {"sources": documents})
    publish_index(output, documents)
    print(json.dumps({"pages_read": count, "pages_failed_this_run": failed}))


if __name__ == "__main__":
    main()
