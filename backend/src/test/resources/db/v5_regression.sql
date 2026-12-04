\set ON_ERROR_STOP on

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

-- Giới hạn việc tạo fixture vào hai database kiểm thử V5.
DO $$
BEGIN
    IF current_database() NOT IN ('hlas_db02_test', 'hlas_db02_v5_fresh_test')
        OR NOT EXISTS (
            SELECT 1 FROM hlas.flyway_schema_history WHERE version = '5' AND success
        ) THEN
        RAISE EXCEPTION 'Chỉ chạy kiểm thử trên database DB-03 đã áp dụng V5';
    END IF;
END;
$$;

-- Tạo một phiên bản riêng cho từng biến thể CRS hoặc hồ sơ duyệt.
DO $area_regression$
DECLARE
    fixture_tag text := replace(gen_random_uuid()::text, '-', '');
    reviewer_id uuid := gen_random_uuid();
    catalog_id uuid := gen_random_uuid();
    case_version_id uuid;
    case_sheet_id uuid;
    case_parcel_id uuid;
    valid_version_id uuid;
    input_geometry public.geometry;
    case_metadata jsonb;
    case_result numeric;
    crs_hash text;
    test_case record;
BEGIN
    INSERT INTO hlas.users (id, username, password_hash, full_name, role, status)
    VALUES (reviewer_id, 'fixture-v5-area-' || fixture_tag, 'disabled-fixture',
        'Kiểm thử V5', 'APPRAISAL_SPECIALIST', 'DISABLED');

    INSERT INTO hlas.datasets (id, code, name, dataset_type, reference_year)
    VALUES (catalog_id, 'v5-area-' || fixture_tag, 'Bản đồ kiểm thử diện tích', 'CADASTRAL', 2014);

    -- Mỗi tờ nháp cần một file gốc. Fixture không cần file thật.
    INSERT INTO hlas.source_files (
        id, original_name, storage_key, mime_type, size_bytes, sha256,
        document_type, file_kind, scope_type, created_by
    )
    VALUES (catalog_id, 'test.pdf', 'fixture-v5/area-' || fixture_tag || '.pdf',
        'application/pdf', 1, repeat('a', 64), 'FIXTURE', 'ORIGINAL', 'BASE', reviewer_id);

    valid_version_id := gen_random_uuid();

    FOR test_case IN
        SELECT * FROM (VALUES
            (1, 'CRS mét đúng, polygon trên biên cho 100 m²', 32648, true),
            (2, 'CRS địa lý dùng độ', 4326, false),
            (3, 'CRS phẳng dùng US survey foot', 2263, false),
            (4, 'Web Mercator', 3857, false),
            (5, 'CRS mét ngoài vùng áp dụng', 32632, false),
            (6, 'Polygon ở ngoài phạm vi phẳng đã duyệt', 32648, false),
            (7, 'Đổi dấu vân tay CRS cục bộ', 32648, false),
            (8, 'Hồ sơ duyệt thiếu', 32648, false),
            (9, 'Hồ sơ duyệt là JSON null', 32648, false),
            (10, 'Tọa độ hồ sơ có JSON null', 32648, false),
            (11, 'Tọa độ hồ sơ là chuỗi', 32648, false),
            (12, 'Mảng phạm vi sai số phần tử', 32648, false),
            (13, 'SRID hồ sơ là chuỗi', 32648, false),
            (14, 'SRID của polygon sai', 32648, false),
            (15, 'Diện tích báo cáo sai', 32648, false),
            (16, 'CRS của phiên bản chưa xác minh', NULL, false),
            (17, 'Cận phạm vi phẳng bị đảo', 32648, false),
            (18, 'Chưa bật phê duyệt tính diện tích', 32648, false),
            (19, 'Hai phạm vi phẳng và WGS84 nằm ở các khu vực khác nhau', 32648, false)
        ) AS input(case_number, label, srid, expect_success)
    LOOP
        IF test_case.case_number = 1 THEN
            case_version_id := valid_version_id;
        ELSE
            case_version_id := gen_random_uuid();
        END IF;
        case_sheet_id := gen_random_uuid();
        case_parcel_id := gen_random_uuid();

        SELECT encode(sha256(convert_to(jsonb_build_array(
            srid, auth_name, auth_srid, srtext, proj4text
        )::text, 'UTF8')), 'hex')
        INTO crs_hash
        FROM public.spatial_ref_sys
        WHERE srid = test_case.srid;

        case_metadata := jsonb_build_object('area_crs_review', jsonb_build_object(
            'srid', test_case.srid,
            'reference', 'fixture kiểm thử phạm vi vùng nhỏ',
            'definition_sha256', crs_hash,
            'bounds_wgs84', jsonb_build_array(104.99, 10.84, 105.01, 10.87),
            'bounds_projected', jsonb_build_array(500000, 1200000, 500100, 1200100)
        ));

        CASE test_case.case_number
            WHEN 7 THEN case_metadata := jsonb_set(
                case_metadata, '{area_crs_review,definition_sha256}', to_jsonb(repeat('0', 64)));
            WHEN 8 THEN case_metadata := '{}';
            WHEN 9 THEN case_metadata := '{"area_crs_review":null}';
            WHEN 10 THEN case_metadata := jsonb_set(
                case_metadata, '{area_crs_review,bounds_projected,0}', 'null');
            WHEN 11 THEN case_metadata := jsonb_set(
                case_metadata, '{area_crs_review,bounds_wgs84,1}', '"10.84"');
            WHEN 12 THEN case_metadata := jsonb_set(
                case_metadata, '{area_crs_review,bounds_projected}', '[500000,1200000,500100]');
            WHEN 13 THEN case_metadata := jsonb_set(case_metadata, '{area_crs_review,srid}', '"32648"');
            WHEN 17 THEN case_metadata := jsonb_set(
                case_metadata, '{area_crs_review,bounds_projected}', '[500100,1200000,500000,1200100]');
            WHEN 19 THEN case_metadata := jsonb_set(
                case_metadata, '{area_crs_review,bounds_projected}', '[700000,1200000,700100,1200100]');
            ELSE NULL;
        END CASE;

        INSERT INTO hlas.dataset_versions (
            id, dataset_id, version_number, parent_version_id, source_crs, srid,
            crs_verified_by, crs_verified_at, area_calculation_approved, quality_metadata, created_by
        )
        VALUES (case_version_id, catalog_id, test_case.case_number,
            CASE WHEN test_case.case_number <> 1 THEN valid_version_id END,
            CASE WHEN test_case.srid IS NOT NULL THEN 'EPSG:' || test_case.srid END, test_case.srid,
            CASE WHEN test_case.srid IS NOT NULL THEN reviewer_id END,
            CASE WHEN test_case.srid IS NOT NULL THEN now() END,
            test_case.srid IS NOT NULL AND test_case.case_number <> 18, case_metadata, reviewer_id);

        INSERT INTO hlas.map_sheets (id, dataset_version_id, sheet_number, source_file_id)
        VALUES (case_sheet_id, case_version_id, '1', catalog_id);

        INSERT INTO hlas.parcels (id, dataset_id)
        VALUES (case_parcel_id, catalog_id);

        -- Hình học tổng hợp có SRID và tọa độ biết trước.
        IF test_case.case_number = 2 THEN
            input_geometry := public.ST_Multi(public.ST_MakeEnvelope(105, 10, 106, 11, 4326));
        ELSIF test_case.case_number = 6 THEN
            input_geometry := public.ST_Multi(public.ST_MakeEnvelope(500095, 1200000, 500105, 1200010, 32648));
        ELSIF test_case.case_number = 19 THEN
            input_geometry := public.ST_Multi(public.ST_MakeEnvelope(700000, 1200000, 700010, 1200010, 32648));
        ELSE
            input_geometry := public.ST_Multi(public.ST_MakeEnvelope(
                500000, 1200000, 500010, 1200010,
                CASE WHEN test_case.case_number = 14 THEN 32632 ELSE coalesce(test_case.srid, 32648) END
            ));
        END IF;

        BEGIN
            INSERT INTO hlas.parcel_versions (
                parcel_id, dataset_id, dataset_version_id, map_sheet_id, parcel_number,
                srid, geometry, computed_area, geometry_status
            )
            VALUES (case_parcel_id, catalog_id, case_version_id, case_sheet_id, '1',
                test_case.srid, input_geometry,
                CASE test_case.case_number WHEN 2 THEN 1 WHEN 15 THEN 99 ELSE 100 END, 'CANDIDATE')
            RETURNING computed_area INTO case_result;

            IF test_case.expect_success IS NOT TRUE OR case_result IS DISTINCT FROM 100::numeric THEN
                RAISE EXCEPTION 'Kết quả ngoài dự kiến: %', test_case.label;
            END IF;
        EXCEPTION WHEN check_violation THEN
            IF test_case.expect_success THEN
                RAISE;
            END IF;
        END;

        IF test_case.case_number = 16 THEN
            INSERT INTO hlas.parcel_versions (
                parcel_id, dataset_id, dataset_version_id, map_sheet_id, parcel_number
            )
            VALUES (case_parcel_id, catalog_id, case_version_id, case_sheet_id, '1');
        END IF;
    END LOOP;

    BEGIN
        UPDATE hlas.dataset_versions
        SET quality_metadata = quality_metadata - 'area_crs_review'
        WHERE id = valid_version_id;

        RAISE EXCEPTION 'Không được bỏ hồ sơ duyệt CRS khi đã lưu diện tích';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;

    RAISE NOTICE 'Đạt các ca hồi quy về diện tích và hồ sơ CRS';
END;
$area_regression$;

-- Dùng chung file gốc qua hai snapshot và kiểm tra lại khi đăng ký thay đổi.
DO $evidence_regression$
DECLARE
    fixture_tag text := replace(gen_random_uuid()::text, '-', '');
    specialist_id uuid := gen_random_uuid();
    catalog_id uuid := gen_random_uuid();
    published_id uuid := gen_random_uuid();
    draft_id uuid := gen_random_uuid();
    published_sheet_id uuid := gen_random_uuid();
    draft_sheet_id uuid := gen_random_uuid();
    published_parcel_id uuid := gen_random_uuid();
    draft_parcel_id uuid := gen_random_uuid();
    published_parcel_version_id uuid := gen_random_uuid();
    draft_parcel_version_id uuid := gen_random_uuid();
    exclusive_file_id uuid := gen_random_uuid();
    shared_file_id uuid := gen_random_uuid();
    decision_file_id uuid := gen_random_uuid();
    pending_file_id uuid := gen_random_uuid();
    exclusive_region_id uuid := gen_random_uuid();
    shared_region_id uuid := gen_random_uuid();
    decision_region_id uuid := gen_random_uuid();
    pending_region_id uuid := gen_random_uuid();
    definition_id_value uuid := gen_random_uuid();
    published_attribute_id uuid := gen_random_uuid();
    fallback_attribute_id uuid := gen_random_uuid();
    stale_attribute_id uuid := gen_random_uuid();
    draft_shared_link_id uuid := gen_random_uuid();
    pending_link_id uuid := gen_random_uuid();
    check_variant integer;
BEGIN
    INSERT INTO hlas.users (id, username, password_hash, full_name, role, status)
    VALUES (specialist_id, 'fixture-v5-evidence-' || fixture_tag, 'disabled-fixture',
        'Kiểm thử chứng cứ V5', 'APPRAISAL_SPECIALIST', 'DISABLED');

    INSERT INTO hlas.source_files (
        id, original_name, storage_key, mime_type, size_bytes, sha256,
        document_type, file_kind, scope_type, page_count, created_by
    )
    SELECT item.file_id, item.file_name, 'fixture-v5/' || fixture_tag || '/' || item.file_name,
        'application/pdf', 1, repeat('a', 64), 'FIXTURE', 'ORIGINAL', 'BASE', 1, specialist_id
    FROM (VALUES
        (exclusive_file_id, 'exclusive.pdf'), (shared_file_id, 'shared.pdf'),
        (decision_file_id, 'decision.pdf'), (pending_file_id, 'pending.pdf')
    ) AS item(file_id, file_name);

    UPDATE hlas.source_files SET document_status = 'REVIEWED'
    WHERE id IN (exclusive_file_id, shared_file_id, decision_file_id);

    INSERT INTO hlas.source_regions (
        id, source_file_id, locator_type, locator, extraction_method, created_by
    )
    SELECT item.region_id, item.file_id, 'PDF_REGION', '{"v":1,"page":1}', 'MANUAL', specialist_id
    FROM (VALUES
        (exclusive_region_id, exclusive_file_id), (shared_region_id, shared_file_id),
        (decision_region_id, decision_file_id), (pending_region_id, pending_file_id)
    ) AS item(region_id, file_id);

    INSERT INTO hlas.datasets (id, code, name, dataset_type, reference_year)
    VALUES (catalog_id, 'v5-evidence-' || fixture_tag, 'Bộ bản đồ kiểm thử', 'CADASTRAL', 2014);

    INSERT INTO hlas.dataset_versions (
        id, dataset_id, version_number, source_crs, srid, crs_verified_by, crs_verified_at, created_by
    )
    VALUES (published_id, catalog_id, 1, 'EPSG:4326 fixture', 4326, specialist_id, now(), specialist_id);

    INSERT INTO hlas.dataset_versions (id, dataset_id, version_number, parent_version_id, created_by)
    VALUES (draft_id, catalog_id, 2, published_id, specialist_id);

    INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
    VALUES (published_id, exclusive_file_id, 'ORIGINAL'), (published_id, shared_file_id, 'ORIGINAL'),
        (draft_id, shared_file_id, 'ORIGINAL'), (draft_id, decision_file_id, 'LEGAL_DECISION'),
        (draft_id, pending_file_id, 'ORIGINAL');

    INSERT INTO hlas.map_sheets (id, dataset_version_id, sheet_number, source_file_id, source_region_id)
    VALUES (published_sheet_id, published_id, '1', exclusive_file_id, exclusive_region_id),
        (draft_sheet_id, draft_id, '1', shared_file_id, shared_region_id);

    INSERT INTO hlas.parcels (id, dataset_id)
    VALUES (published_parcel_id, catalog_id), (draft_parcel_id, catalog_id);

    INSERT INTO hlas.parcel_versions (
        id, parcel_id, dataset_id, dataset_version_id, map_sheet_id, parcel_number, source_region_id
    )
    VALUES (published_parcel_version_id, published_parcel_id, catalog_id, published_id,
            published_sheet_id, '1', exclusive_region_id),
        (draft_parcel_version_id, draft_parcel_id, catalog_id, draft_id, draft_sheet_id, '1', shared_region_id);

    UPDATE hlas.dataset_versions SET status = 'VALIDATED' WHERE id = published_id;
    UPDATE hlas.dataset_versions
    SET status = 'PUBLISHED', published_by = specialist_id, published_at = now()
    WHERE id = published_id;

    INSERT INTO hlas.attribute_definitions (id, code, display_name, value_type)
    VALUES (definition_id_value, 'v5-evidence-' || fixture_tag, 'Thuộc tính kiểm thử', 'TEXT');

    INSERT INTO hlas.attribute_records (
        id, definition_id, parcel_version_id, value, assertion_type, created_by
    )
    VALUES (published_attribute_id, definition_id_value, published_parcel_version_id,
            '"published"', 'DOCUMENT_RECORDED', specialist_id),
        (fallback_attribute_id, definition_id_value, draft_parcel_version_id,
            '"fallback"', 'DOCUMENT_RECORDED', specialist_id),
        (stale_attribute_id, definition_id_value, draft_parcel_version_id,
            '"stale"', 'DOCUMENT_RECORDED', specialist_id);

    BEGIN
        INSERT INTO hlas.evidence_links (attribute_record_id, source_region_id, relation_type, created_by)
        VALUES (fallback_attribute_id, exclusive_region_id, 'SUPPORTS', specialist_id);
        RAISE EXCEPTION 'V5 phải từ chối gắn nguồn chỉ đăng ký ở phiên bản khác';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;

    INSERT INTO hlas.evidence_links (id, attribute_record_id, source_region_id, relation_type, created_by)
    VALUES (gen_random_uuid(), published_attribute_id, shared_region_id, 'SUPPORTS', specialist_id),
        (draft_shared_link_id, fallback_attribute_id, shared_region_id, 'SUPPORTS', specialist_id),
        (gen_random_uuid(), fallback_attribute_id, decision_region_id, 'SUPPORTS', specialist_id),
        (gen_random_uuid(), stale_attribute_id, shared_region_id, 'SUPPORTS', specialist_id),
        (pending_link_id, fallback_attribute_id, pending_region_id, 'SUPPORTS', specialist_id);

    BEGIN
        UPDATE hlas.evidence_links SET source_region_id = exclusive_region_id WHERE id = draft_shared_link_id;
        RAISE EXCEPTION 'V5 phải từ chối đổi liên kết sang nguồn ở phiên bản khác';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;

    -- Duyệt phải chặn cả nguồn đang chờ duyệt và nguồn mất đăng ký sau khi tiếp nhận.
    FOR check_variant IN 1..2 LOOP
        IF check_variant = 2 THEN
            UPDATE hlas.source_files SET document_status = 'REVIEWED' WHERE id = pending_file_id;
            DELETE FROM hlas.dataset_sources
            WHERE dataset_version_id = draft_id AND source_file_id = pending_file_id;
        END IF;

        BEGIN
            UPDATE hlas.evidence_links
            SET status = 'VERIFIED', verified_by = specialist_id, verified_at = now()
            WHERE id = pending_link_id;
            RAISE EXCEPTION 'Không được duyệt liên kết thiếu điều kiện nguồn, ca %', check_variant;
        EXCEPTION WHEN check_violation THEN
            NULL;
        END;
    END LOOP;

    UPDATE hlas.evidence_links SET status = 'REJECTED' WHERE id = pending_link_id;

    BEGIN
        UPDATE hlas.evidence_links SET status = 'DRAFT' WHERE id = pending_link_id;
        RAISE EXCEPTION 'Mở lại liên kết bị từ chối phải kiểm tra đăng ký nguồn';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;

    UPDATE hlas.evidence_links
    SET status = 'VERIFIED', verified_by = specialist_id, verified_at = now()
    WHERE attribute_record_id IN (published_attribute_id, fallback_attribute_id, stale_attribute_id)
        AND id <> pending_link_id;

    UPDATE hlas.attribute_records
    SET status = 'VERIFIED', verified_by = specialist_id, verified_at = now()
    WHERE id IN (published_attribute_id, fallback_attribute_id);

    IF (SELECT count(*) FROM hlas.current_verified_parcel_attributes
        WHERE id IN (published_attribute_id, fallback_attribute_id)) <> 2 THEN
        RAISE EXCEPTION 'Cùng file đăng ký ở hai phiên bản phải dùng được cho từng phiên bản';
    END IF;

    DELETE FROM hlas.dataset_sources
    WHERE dataset_version_id = draft_id AND source_file_id = shared_file_id;

    BEGIN
        UPDATE hlas.attribute_records
        SET status = 'VERIFIED', verified_by = specialist_id, verified_at = now()
        WHERE id = stale_attribute_id;
        RAISE EXCEPTION 'Phải kiểm tra lại đăng ký nguồn khi xác minh thuộc tính';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;

    IF NOT EXISTS (SELECT 1 FROM hlas.current_verified_parcel_attributes WHERE id = fallback_attribute_id) THEN
        RAISE EXCEPTION 'Nguồn quyết định còn hợp lệ vẫn phải hỗ trợ thuộc tính';
    END IF;

    INSERT INTO hlas.evidence_links (attribute_record_id, source_region_id, relation_type, created_by)
    VALUES (stale_attribute_id, decision_region_id, 'SUPPORTS', specialist_id);

    UPDATE hlas.evidence_links
    SET status = 'VERIFIED', verified_by = specialist_id, verified_at = now()
    WHERE attribute_record_id = stale_attribute_id AND source_region_id = decision_region_id;

    UPDATE hlas.attribute_records
    SET status = 'VERIFIED', verified_by = specialist_id, verified_at = now()
    WHERE id = stale_attribute_id;

    IF NOT EXISTS (SELECT 1 FROM hlas.current_verified_parcel_attributes WHERE id = stale_attribute_id) THEN
        RAISE EXCEPTION 'Thuộc tính có thể chỉ dùng nguồn LEGAL_DECISION hợp lệ';
    END IF;

    DELETE FROM hlas.dataset_sources
    WHERE dataset_version_id = draft_id AND source_file_id = decision_file_id;

    IF EXISTS (SELECT 1 FROM hlas.current_verified_parcel_attributes
        WHERE id IN (fallback_attribute_id, stale_attribute_id))
        OR NOT EXISTS (SELECT 1 FROM hlas.current_verified_parcel_attributes WHERE id = published_attribute_id) THEN
        RAISE EXCEPTION 'View phải ẩn thuộc tính hết nguồn hợp lệ và giữ thuộc tính ở phiên bản khác';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM hlas.attribute_records WHERE id = fallback_attribute_id AND status = 'VERIFIED')
        OR (SELECT count(*) FROM hlas.evidence_links
            WHERE attribute_record_id = fallback_attribute_id AND status = 'VERIFIED') <> 2 THEN
        RAISE EXCEPTION 'Gỡ đăng ký nguồn phải giữ nguyên lịch sử xác minh';
    END IF;

    RAISE NOTICE 'Đạt các ca hồi quy về phạm vi chứng cứ';
END;
$evidence_regression$;

ROLLBACK;
