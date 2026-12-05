-- Fixture tổng hợp. Chạy trong transaction sau khi đã áp dụng migration V7.
DO $fixture$
DECLARE
    fixture_actor uuid := '01000000-0000-0000-0000-000000000001';
    second_actor uuid := '01000000-0000-0000-0000-000000000002';
    pdf_file uuid := '02000000-0000-0000-0000-000000000001';
    pdf_region uuid := '03000000-0000-0000-0000-000000000001';
    scan_file uuid := '02000000-0000-0000-0000-000000000002';
    scan_region uuid := '03000000-0000-0000-0000-000000000002';
    render_file uuid := '02000000-0000-0000-0000-000000000003';
    workbook_file uuid := '02000000-0000-0000-0000-000000000004';
    workbook_region uuid := '03000000-0000-0000-0000-000000000004';
    case_file uuid := '02000000-0000-0000-0000-000000000005';
    case_region uuid := '03000000-0000-0000-0000-000000000005';
    case_one uuid := '04000000-0000-0000-0000-000000000001';
    case_two uuid := '04000000-0000-0000-0000-000000000002';
    case_doc uuid := '05000000-0000-0000-0000-000000000001';
    selected_dataset uuid;
    selected_version uuid;
    selected_sheet uuid;
    selected_parcel uuid;
    selected_parcel_version uuid;
    selected_region uuid;
    selected_file uuid;
    boundary public.geometry := public.ST_Multi(public.ST_MakeEnvelope(105.000, 21.000, 105.004, 21.003, 4326));
    raster_bounds public.geometry := public.ST_Transform(public.ST_MakeEnvelope(104.999, 20.999, 105.006, 21.004, 4326), 3857);
    item record;
    attribute uuid;
BEGIN
    IF current_database() NOT IN ('hlas_core01_test', 'hlas_core01_upgrade_test')
        OR NOT EXISTS (SELECT 1 FROM hlas.flyway_schema_history WHERE version = '7' AND success) THEN
        RAISE EXCEPTION 'Fixture CORE-01 chỉ dùng trên database kiểm thử đã áp dụng V7';
    END IF;

    INSERT INTO hlas.users (id, username, password_hash, full_name, role, status)
    VALUES (fixture_actor, 'core01-fixture-a', 'disabled-fixture', 'Chuyên viên tổng hợp A', 'APPRAISAL_SPECIALIST', 'DISABLED'),
           (second_actor, 'core01-fixture-b', 'disabled-fixture', 'Chuyên viên tổng hợp B', 'APPRAISAL_SPECIALIST', 'DISABLED');

    -- Metadata cho tệp sinh trong kho kiểm thử cục bộ.
    INSERT INTO hlas.source_files (id, original_name, storage_key, mime_type, size_bytes, sha256, document_type,
                                   file_kind, scope_type, document_status, page_count, created_by)
    VALUES (pdf_file, 'chung-cu-mau.pdf', 'core01/base.pdf', 'application/pdf', 1, repeat('a',64),
            'FIXTURE', 'ORIGINAL', 'BASE', 'RECEIVED', 2, fixture_actor),
           (scan_file, 'scan-mau.png', 'core01/scan.png', 'image/png', 1, repeat('a',64),
            'FIXTURE', 'ORIGINAL', 'BASE', 'RECEIVED', NULL, fixture_actor),
           (render_file, 'ban-do-mau.png', 'core01/display.png', 'image/png', 1, repeat('a',64),
            'FIXTURE', 'DERIVED', 'BASE', 'RECEIVED', NULL, fixture_actor),
           (workbook_file, 'so-muc-ke-mau.xlsx', 'core01/registry.xlsx',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1, repeat('a',64),
            'FIXTURE', 'ORIGINAL', 'BASE', 'RECEIVED', NULL, fixture_actor),
           (case_file, 'trich-do-mau.pdf', 'core01/case.pdf', 'application/pdf', 1, repeat('a',64),
            'FIXTURE', 'ORIGINAL', 'CASE', 'RECEIVED', 2, fixture_actor);

    UPDATE hlas.source_files SET document_status = 'REVIEWED'
    WHERE id IN (pdf_file, scan_file, render_file, workbook_file);

    INSERT INTO hlas.source_regions (id, source_file_id, locator_type, locator, extraction_method, created_by)
    VALUES (pdf_region, pdf_file, 'PDF_REGION', '{"v":1,"page":2,"bbox":[0.1,0.1,0.8,0.5]}', 'MANUAL', fixture_actor),
           (scan_region, scan_file, 'IMAGE_REGION', '{"v":1,"bbox":[0.1,0.1,0.8,0.5]}', 'MANUAL', fixture_actor),
           (workbook_region, workbook_file, 'EXCEL_CELL', '{"v":1,"sheet":"Mục kê mẫu","range":"B3:C4"}', 'MANUAL', fixture_actor),
           (case_region, case_file, 'PDF_REGION', '{"v":1,"page":1}', 'MANUAL', fixture_actor);

    FOR item IN SELECT * FROM (VALUES
        (1, 'CADASTRAL_1997', 'CADASTRAL', 1997),
        (2, 'CADASTRAL_2014', 'CADASTRAL', 2014),
        (3, 'GENERAL_PLANNING', 'PLANNING', NULL),
        (4, 'ZONING_PLANNING', 'PLANNING', NULL),
        (5, 'LAND_USE_PLANNING', 'PLANNING', NULL)
    ) AS seed(i, code, kind, year)
    LOOP
        selected_dataset := ('10000000-0000-0000-0000-' || lpad(item.i::text, 12, '0'))::uuid;
        selected_version := ('20000000-0000-0000-0000-' || lpad(item.i::text, 12, '0'))::uuid;
        selected_sheet := ('30000000-0000-0000-0000-' || lpad(item.i::text, 12, '0'))::uuid;
        selected_parcel := ('40000000-0000-0000-0000-' || lpad(item.i::text, 12, '0'))::uuid;
        selected_parcel_version := ('50000000-0000-0000-0000-' || lpad(item.i::text, 12, '0'))::uuid;
        selected_region := CASE WHEN item.i = 1 THEN scan_region ELSE pdf_region END;
        selected_file := CASE WHEN item.i = 1 THEN scan_file ELSE pdf_file END;

        INSERT INTO hlas.datasets (id, code, name, dataset_type, reference_year)
        VALUES (selected_dataset, item.code, 'Bản đồ tổng hợp ' || item.i, item.kind, item.year);
        INSERT INTO hlas.dataset_versions (id, dataset_id, version_number, source_crs, srid, crs_verified_by, crs_verified_at, created_by)
        VALUES (selected_version, selected_dataset, 1, 'EPSG:4326', 4326, fixture_actor, now(), fixture_actor);
        INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
        VALUES (selected_version, selected_file, 'ORIGINAL');

        IF item.i IN (2, 3) THEN
            INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role, processing_metadata)
            VALUES (selected_version, render_file, 'PROCESSED', jsonb_build_object('display_raster',
                    jsonb_build_object('approved', true, 'projection', 'EPSG:3857', 'extent',
                        jsonb_build_array(public.ST_XMin(raster_bounds), public.ST_YMin(raster_bounds),
                                          public.ST_XMax(raster_bounds), public.ST_YMax(raster_bounds)))));
        END IF;
        IF item.i = 2 THEN
            INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
            VALUES (selected_version, workbook_file, 'ORIGINAL');
        END IF;

        IF item.kind = 'CADASTRAL' THEN
            INSERT INTO hlas.map_sheets (id, dataset_version_id, sheet_number, srid, source_file_id,
                                         source_region_id, raster_file_id)
            VALUES (selected_sheet, selected_version, '01', 4326, selected_file, selected_region,
                    CASE WHEN item.i = 1 THEN scan_file END);
            INSERT INTO hlas.parcels (id, dataset_id) VALUES (selected_parcel, selected_dataset);
            INSERT INTO hlas.parcel_versions (id, parcel_id, dataset_id, dataset_version_id, map_sheet_id, parcel_number,
                                               srid, geometry, geometry_status, source_region_id)
            VALUES (selected_parcel_version, selected_parcel, selected_dataset, selected_version, selected_sheet, '002',
                    4326, CASE WHEN item.i = 2 THEN boundary END,
                    CASE WHEN item.i = 2 THEN 'VERIFIED' ELSE 'NOT_DIGITIZED' END, selected_region);
        ELSE
            INSERT INTO hlas.planning_zones (dataset_version_id, zone_code, zone_name, land_use_code, srid, geometry, source_region_id)
            VALUES (selected_version, 'FIXTURE', 'Vùng tổng hợp', 'TEST', 4326, boundary, selected_region);
        END IF;

        UPDATE hlas.dataset_versions SET status = 'VALIDATED' WHERE id = selected_version;
        UPDATE hlas.dataset_versions SET status = 'PUBLISHED', published_by = fixture_actor, published_at = now()
        WHERE id = selected_version;
    END LOOP;

    INSERT INTO hlas.attribute_definitions (id, code, display_name, value_type)
    VALUES ('06000000-0000-0000-0000-000000000001', 'CORE01_FIXTURE', 'Nội dung tổng hợp', 'TEXT');
    INSERT INTO hlas.attribute_records (id, definition_id, parcel_version_id, value, assertion_type, created_by)
    VALUES ('07000000-0000-0000-0000-000000000001', '06000000-0000-0000-0000-000000000001',
            '50000000-0000-0000-0000-000000000002', '"Giá trị trong tài liệu mẫu"', 'DOCUMENT_RECORDED', fixture_actor)
    RETURNING id INTO attribute;
    INSERT INTO hlas.evidence_links (id, attribute_record_id, source_region_id, relation_type, created_by)
    VALUES ('08000000-0000-0000-0000-000000000001', attribute, pdf_region, 'SUPPORTS', fixture_actor),
           ('08000000-0000-0000-0000-000000000002', attribute, workbook_region, 'SUPPORTS', fixture_actor);
    UPDATE hlas.evidence_links SET status = 'VERIFIED', verified_by = fixture_actor, verified_at = now()
    WHERE attribute_record_id = attribute;
    UPDATE hlas.attribute_records SET status = 'VERIFIED', verified_by = fixture_actor, verified_at = now()
    WHERE id = attribute;

    INSERT INTO hlas.appraisal_cases (id, owner_id, title)
    VALUES (case_one, fixture_actor, 'Hồ sơ tổng hợp A'), (case_two, second_actor, 'Hồ sơ tổng hợp B');
    INSERT INTO hlas.case_documents (id, case_id, source_file_id, provider, created_by)
    VALUES (case_doc, case_one, case_file, 'Đơn vị tổng hợp', fixture_actor);
END;
$fixture$;
