#!/usr/bin/env python3
"""Register original map documents in an existing draft on the isolated test database."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
from uuid import UUID

DATABASE = "hlas_final_integration_test"

SQL = """
DO $import$
DECLARE
    payload jsonb := current_setting('hlas.original_payload')::jsonb;
    target uuid := (payload->>'version')::uuid;
    actor uuid := (payload->>'actor')::uuid;
    original jsonb;
    source_id uuid;
BEGIN
    IF current_database() <> 'hlas_final_integration_test' THEN
        RAISE EXCEPTION 'Database đích không phải database thử nghiệm tích hợp.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM hlas.users WHERE id = actor AND role = 'ADMIN' AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'Cần tài khoản quản trị đang hoạt động.';
    END IF;
    PERFORM 1 FROM hlas.dataset_versions v
    JOIN hlas.datasets d ON d.id = v.dataset_id
    WHERE v.id = target AND v.status = 'DRAFT' AND d.code = payload->>'group'
    FOR UPDATE OF v;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Cần đúng phiên bản nháp của nhóm nguồn.';
    END IF;

    FOR original IN SELECT value FROM jsonb_array_elements(payload->'files') LOOP
        SELECT file.id INTO source_id FROM hlas.source_files file
        WHERE file.storage_key = original->>'key' AND file.scope_type = 'BASE'
          AND file.file_kind = 'ORIGINAL' AND file.document_status <> 'REVOKED'
          AND file.sha256 = original->>'sha256';
        IF source_id IS NULL THEN
            INSERT INTO hlas.source_files (
                original_name, storage_key, mime_type, size_bytes, sha256, document_type,
                file_kind, scope_type, created_by
            ) VALUES (
                original->>'name', original->>'key', original->>'media', (original->>'size')::bigint,
                original->>'sha256', 'Bản đồ nguồn', 'ORIGINAL', 'BASE', actor
            ) RETURNING id INTO source_id;
        END IF;
        INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
        VALUES (target, source_id, 'ORIGINAL')
        ON CONFLICT (dataset_version_id, source_file_id, source_role) DO NOTHING;
    END LOOP;
END;
$import$;
"""

MEDIA_TYPES = {
    ".pdf": "application/pdf",
    ".dxf": "application/dxf",
    ".dwg": "application/octet-stream",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}


def entry(root, proposed):
    path = proposed.resolve(strict=True)
    if not path.is_file() or not path.is_relative_to(root) or proposed.is_symlink():
        raise ValueError("Cần tệp thật nằm trong kho thử nghiệm.")
    media_type = MEDIA_TYPES.get(path.suffix.lower())
    size = path.stat().st_size
    if media_type is None or not 0 < size <= 512 * 1024**2:
        raise ValueError("Định dạng hoặc dung lượng tài liệu nguồn không được hỗ trợ.")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"key": path.relative_to(root).as_posix(), "name": path.name, "media": media_type,
            "size": size, "sha256": digest}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--storage-root", type=Path, required=True)
    parser.add_argument("--file", type=Path, action="append", required=True)
    parser.add_argument("--group", required=True, choices=(
        "CADASTRAL_1997", "CADASTRAL_2014", "GENERAL_PLANNING", "ZONING_PLANNING", "LAND_USE_PLANNING"))
    parser.add_argument("--version", required=True, type=UUID)
    parser.add_argument("--actor", required=True, type=UUID)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if len(args.file) > 16 or not 1 <= args.port <= 65535:
        parser.error("Tối đa 16 tệp mỗi lượt, chỉ kết nối cổng thử nghiệm loopback.")
    root = args.storage_root.resolve(strict=True)
    files = [entry(root, path) for path in args.file]
    if args.apply:
        payload = json.dumps({"version": str(args.version), "actor": str(args.actor),
                              "group": args.group, "files": files}).replace("'", "''")
        command = ["psql", "-X", "-w", "-q", "-h", "127.0.0.1", "-p", str(args.port), "-d", DATABASE,
                   "-v", "ON_ERROR_STOP=1"]
        run = "BEGIN;\nSELECT set_config('hlas.original_payload', '" + payload + "', true) \\gset\n"
        subprocess.run(command, input=run + SQL + "\nCOMMIT;\n", text=True, encoding="utf-8", check=True)
    print(json.dumps({"documents": len(files), "group": args.group, "applied": args.apply}))


if __name__ == "__main__":
    main()
