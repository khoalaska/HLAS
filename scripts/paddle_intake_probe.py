"""Đo PaddleOCR cục bộ trên một trang. Chỉ báo cáo số lượng và thời gian."""
import argparse
import json
import math
import os
import re
import subprocess
import sys
from decimal import Decimal
from html.parser import HTMLParser
from pathlib import Path
from time import perf_counter
from unicodedata import normalize


class TableRows(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.row = []
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row = []
        if tag in {"td", "th"}:
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in {"td", "th"} and self.cell is not None:
            self.row.append("".join(self.cell).strip())
            self.cell = None
        if tag == "tr" and len(self.row) >= 3:
            self.rows.append(self.row)


def deny_network(event, _args):
    if event in {"socket.connect", "socket.getaddrinfo"}:
        raise RuntimeError("Benchmark PaddleOCR chỉ sử dụng model cục bộ.")


FIELD_LABELS = {
    "SHEET_NUMBER": r"(?:số\s+tờ(?:\s+bản\s+đồ(?:\s+địa\s+chính)?)?|tờ\s+bản\s+đồ(?:\s+địa\s+chính)?(?:\s+số)?)",
    "PARCEL_NUMBER": r"(?:số\s+thửa(?:\s+đất)?|thửa(?:\s+đất)?\s+số)",
    "APPLICANT_NAME": r"(?:họ\s+và\s+tên\s+người\s+đăng\s+ký|người\s+đăng\s+ký|người\s+đề\s+nghị)",
    "APPLICANT_ADDRESS": r"địa\s+chỉ\s+người\s+đăng\s+ký",
    "LAND_USER": r"(?:người|chủ)\s+sử\s+dụng(?:\s+đất)?",
    "PARCEL_ADDRESS": r"địa\s+chỉ\s+thửa\s+đất",
    "LAND_TYPE": r"(?:loại\s+đất|mục\s+đích\s+sử\s+dụng(?:\s+đất)?)",
    "DECLARED_AREA_M2": r"diện\s+tích\s+(?:kê\s+khai|khai\s+báo)(?:\s*\(m[²2]\))?",
}
LABEL = re.compile(
    r"(?<!\w)(?:" + "|".join(f"(?P<{field}>{label})" for field, label in FIELD_LABELS.items())
    + r"|(?:số\s+)?(?:cccd|cmnd|điện\s+thoại)|sinh\s+năm)\s*[:：=]\s*",
    re.IGNORECASE,
)
IDENTIFIER = re.compile(r"\d[\w]*(?:[-/][\w]+)*")
PRINTED_PARCEL_NUMBER = re.compile(IDENTIFIER.pattern + r"(?:\s*\([0-9]{1,4}\))?")
SQUARE_METERS = re.compile(r"(?P<value>\d+(?:[.,]\d+)?)\s*(?:m[²2])?", re.IGNORECASE)


def value_key(field, value):
    value = normalize("NFC", " ".join(str(value).split()))
    if field in {"SHEET_NUMBER", "PARCEL_NUMBER"}:
        pattern = PRINTED_PARCEL_NUMBER if field == "PARCEL_NUMBER" else IDENTIFIER
        match = pattern.match(value)
        return match.group().replace(" ", "").casefold() if match else None
    if field == "DECLARED_AREA_M2":
        match = SQUARE_METERS.fullmatch(value)
        return Decimal(match["value"].replace(",", ".")) if match else None
    return value.casefold() or None


def field_values(blocks, width, height):
    found = {}
    for block in blocks:
        box = block.get("block_bbox")
        if block.get("block_label") == "table" or box is None or len(box) != 4:
            continue
        left, top, right, bottom = box
        if not (0 <= left < right <= width and 0 <= top < bottom <= height):
            continue
        # Chấm chính phần trích văn bản trong block, không coi bbox của block là bbox riêng của một ô.
        content = normalize("NFC", str(block.get("block_content", "")))
        for line in content.replace("**", "").splitlines():
            matches = list(LABEL.finditer(line))
            for index, match in enumerate(matches):
                field = match.lastgroup
                if field is None:
                    continue
                end = matches[index + 1].start() if index + 1 < len(matches) else len(line)
                value = value_key(field, line[match.end():end].strip(" \t,;"))
                if value is not None:
                    found.setdefault(field, set()).add(value)
    return found


def score_fields(actual, expected):
    correct = incorrect = missing = conflicts = 0
    for field, expected_value in expected.items():
        values = actual.get(field, set())
        if not values:
            missing += 1
        elif len(values) > 1:
            conflicts += 1
        elif values == {value_key(field, expected_value)}:
            correct += 1
        else:
            incorrect += 1
    return {"correct": correct, "wrong": incorrect, "missing": missing, "conflicts": conflicts}


def worker(args):
    sys.addaudithook(deny_network)
    os.environ["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True"
    os.environ["OMP_NUM_THREADS"] = "2"
    import pymupdf
    import numpy as np

    with pymupdf.open(args.pdf) as pdf:
        if not 1 <= args.page <= len(pdf):
            raise ValueError("Trang ngoài phạm vi tài liệu.")
        page = pdf[args.page - 1]
        region = pymupdf.Rect(args.crop) if args.crop else page.rect
        if region.is_empty or not all(map(math.isfinite, region)) or not page.rect.contains(region):
            raise ValueError("Vùng thử nghiệm phải nằm trong trang PDF.")
        scale = min(3, 2400 / max(region.width, region.height))
        image = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), clip=region, alpha=False)
        pixels = np.frombuffer(image.samples, dtype=np.uint8).reshape(image.height, image.width, 3)
        pixels = pixels[:, :, ::-1].copy()

    started = perf_counter()
    expected = json.loads(args.expected.read_text(encoding="utf-8"))
    if args.engine == "vl":
        from paddleocr import PaddleOCRVL
        pipeline = PaddleOCRVL(paddlex_config=str(args.config), device="cpu", cpu_threads=2,
                              use_doc_orientation_classify=False, use_doc_unwarping=False,
                              use_layout_detection=False if args.crop else None)
        options = {"layout_shape_mode": "rect", "merge_layout_blocks": False, "use_queues": False}
        if args.crop:
            options.update(use_layout_detection=False, prompt_label="ocr", max_new_tokens=64)
        predictions = pipeline.predict(pixels, **options)
        if len(predictions) != 1:
            raise ValueError("Cần đúng một kết quả cho trang kiểm thử.")
        document = predictions[0].json.get("res", predictions[0].json)
        blocks = document.get("parsing_res_list", [])
        fields = field_values(blocks, image.width, image.height)
        print(json.dumps({"engine": "PaddleOCR-VL", "page": args.page,
                          "elapsed_ms": round((perf_counter() - started) * 1000),
                          "blocks": len(blocks), "cropped": args.crop is not None,
                          "fields": score_fields(fields, expected["fields"])}))
        return

    from paddleocr import PPStructureV3
    pipeline = PPStructureV3(paddlex_config=str(args.config), device="cpu", cpu_threads=2,
                            use_doc_orientation_classify=False, use_doc_unwarping=False)
    predictions = pipeline.predict(pixels)
    expected_rows = [tuple(str(value) for value in row) for row in expected["rows"]]
    counts = []
    for page_result in predictions:
        document = page_result.json.get("res", page_result.json)
        for table in document.get("table_res_list", []):
            parser = TableRows()
            parser.feed(table.get("pred_html", ""))
            numbered = [row for row in parser.rows if row[0].isdigit()]
            differences = 0
            for actual, reference in zip(numbered, expected_rows):
                if int(actual[0]) != int(reference[0]):
                    differences += 1
                    continue
                try:
                    coordinates = tuple(Decimal(value.replace(",", ".")) for value in actual[1:3])
                    target = tuple(Decimal(value.replace(",", ".")) for value in reference[1:3])
                    differences += int(coordinates != target)
                except ArithmeticError:
                    differences += 1
            counts.append({"rows": len(numbered), "wrong": differences,
                           "missing": max(0, len(expected_rows) - len(numbered)),
                           "extra": max(0, len(numbered) - len(expected_rows)),
                           "cell_boxes": len(table.get("cell_box_list", []))})
    print(json.dumps({"elapsed_ms": round((perf_counter() - started) * 1000),
                      "expected_rows": len(expected_rows), "tables": counts}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=("structure", "vl"), default="structure")
    parser.add_argument("--pdf", type=Path, required=True)
    parser.add_argument("--page", type=int, required=True)
    parser.add_argument("--crop", nargs=4, type=float, metavar=("LEFT", "TOP", "RIGHT", "BOTTOM"),
                        help="Giới hạn vùng OCR theo tọa độ point của trang PDF.")
    parser.add_argument("--expected", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True, help="Cấu hình PaddleX trỏ đến model đã có tại máy.")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.worker:
        worker(args)
        return
    if not all(path.is_file() for path in [args.pdf, args.expected, args.config]):
        parser.error("Cần PDF, đáp án và cấu hình model cục bộ.")
    try:
        subprocess.run([sys.executable, "-B", __file__, *sys.argv[1:], "--worker"], check=True, timeout=180)
    except subprocess.TimeoutExpired:
        raise SystemExit("PaddleOCR vượt giới hạn 180 giây.") from None


if __name__ == "__main__":
    main()
