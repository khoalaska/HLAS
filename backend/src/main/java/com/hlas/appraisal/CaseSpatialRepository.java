package com.hlas.appraisal;

import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

@Repository
class CaseSpatialRepository {
    private final JdbcClient jdbc;
    private final JsonMapper json;

    CaseSpatialRepository(JdbcClient jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    Optional<Target> target(UUID caseId, UUID owner, boolean lock) {
        String suffix = lock ? " FOR UPDATE" : "";
        return jdbc.sql("""
                SELECT current_input_id, revision FROM hlas.appraisal_cases
                WHERE id = :caseId AND owner_id = :owner AND archived_at IS NULL
                """ + suffix).param("caseId", caseId).param("owner", owner)
                .query((row, index) -> new Target(row.getObject(1, UUID.class), row.getLong(2))).optional();
    }

    Optional<JsonNode> latest(UUID caseId, UUID input) {
        return jdbc.sql("""
                SELECT result::text FROM hlas.case_spatial_runs
                WHERE case_id = :caseId AND case_input_id = :input ORDER BY created_at DESC, id DESC LIMIT 1
                """).param("caseId", caseId).param("input", input)
                .query((row, index) -> json.readTree(row.getString(1))).optional();
    }

    void save(UUID caseId, Target target, JsonNode result) {
        jdbc.sql("""
                INSERT INTO hlas.case_spatial_runs (case_id, case_input_id, case_revision, result)
                VALUES (:caseId, :input, :revision, CAST(:result AS jsonb))
                """).param("caseId", caseId).param("input", target.input())
                .param("revision", target.revision()).param("result", result.toString()).update();
    }

    Optional<Version> publishedVersion(String group) {
        return jdbc.sql("""
                SELECT version.id, dataset.name || ' · v' || version.version_number, dataset.dataset_type,
                       NOT EXISTS (SELECT 1 FROM hlas.dataset_sources registration
                           JOIN hlas.source_files source ON source.id = registration.source_file_id
                           WHERE registration.dataset_version_id = version.id AND source.document_status <> 'REVIEWED')
                FROM hlas.dataset_versions version JOIN hlas.datasets dataset ON dataset.id = version.dataset_id
                WHERE dataset.code = :group AND version.status = 'PUBLISHED'
                ORDER BY version.version_number DESC, version.id LIMIT 1
                """).param("group", group)
                .query((row, index) -> new Version(row.getObject(1, UUID.class), row.getString(2),
                        "CADASTRAL".equals(row.getString(3)), row.getBoolean(4))).optional();
    }

    Optional<JsonNode> intersect(UUID input, UUID origin, String ewkt, String group, Version version) {
        String datasetType = version.cadastral() ? "CADASTRAL" : "PLANNING";
        String coverageKey = version.cadastral() ? "cadastral_coverage" : "planning_coverage";
        return jdbc.sql(INTERSECT).param("input", input).param("group", group).param("version", version.id())
                .param("origin", origin).param("ewkt", ewkt).param("datasetType", datasetType)
                .param("coverageKey", coverageKey)
                .query((row, index) -> json.readTree(row.getString(1))).optional();
    }

    record Version(UUID id, String label, boolean cadastral, boolean sourcesReviewed) {}
    record Target(UUID input, long revision) {}

    private static final String INTERSECT = PlanningAnalysisRepository.COVERAGE_SQL + """
            , valid_coverage AS MATERIALIZED (
                SELECT * FROM coverage
                WHERE public.ST_SRID(footprint) = srid
                  AND public.GeometryType(footprint) IN ('POLYGON', 'MULTIPOLYGON')
                  AND NOT public.ST_IsEmpty(footprint) AND public.ST_IsValid(footprint)
            ), covered AS MATERIALIZED (
                SELECT *, public.ST_CollectionExtract(public.ST_Intersection(shape, footprint), 3) AS inside,
                       NOT public.ST_Covers(footprint, shape) AS incomplete
                FROM valid_coverage
            ), objects AS MATERIALIZED (
                SELECT parcel.id, parcel.geometry, 'PARCEL' AS kind, sheet.sheet_number, parcel.parcel_number,
                       NULL::varchar AS code, parcel.source_region_id, parcel.geometry_status = 'VERIFIED' AS checked
                FROM covered
                JOIN hlas.parcel_versions parcel ON parcel.dataset_version_id = covered.id
                    AND parcel.geometry IS NOT NULL AND parcel.geometry && covered.inside
                JOIN hlas.map_sheets sheet ON sheet.id = parcel.map_sheet_id
                    AND sheet.dataset_version_id = parcel.dataset_version_id
                WHERE :datasetType = 'CADASTRAL' AND public.ST_Intersects(parcel.geometry, covered.inside)
                UNION ALL
                SELECT zone.id, zone.geometry, 'PLANNING_ZONE', NULL, NULL, zone.land_use_code,
                       zone.source_region_id, zone.land_use_code IS NOT NULL
                FROM covered JOIN hlas.planning_zones zone ON zone.dataset_version_id = covered.id
                    AND zone.geometry && covered.inside
                WHERE :datasetType = 'PLANNING' AND public.ST_Intersects(zone.geometry, covered.inside)
            ), pieces AS MATERIALIZED (
                SELECT object.*, source.id AS file_id, source.original_name, region.locator_type, region.locator,
                       (object.checked AND source.scope_type = 'BASE' AND source.file_kind = 'ORIGINAL'
                           AND source.document_status = 'REVIEWED' AND region.locator_type <> 'FILE'
                           AND EXISTS (SELECT 1 FROM hlas.dataset_sources match_source
                               WHERE match_source.dataset_version_id = covered.id AND match_source.source_file_id = source.id
                                 AND match_source.source_role IN ('ORIGINAL','LEGAL_DECISION'))) IS TRUE AS verified,
                       public.ST_CollectionExtract(public.ST_Intersection(object.geometry, covered.inside), 3) AS piece
                FROM covered CROSS JOIN objects object
                LEFT JOIN hlas.source_regions region ON region.id = object.source_region_id
                LEFT JOIN hlas.source_files source ON source.id = region.source_file_id
            ), matches AS MATERIALIZED (
                SELECT *, public.ST_Area(piece)::numeric AS area_m2 FROM pieces WHERE NOT public.ST_IsEmpty(piece)
            ), counts AS (
                SELECT count(*) AS total, count(*) FILTER (WHERE NOT verified) AS review FROM matches WHERE area_m2 > 0
            ), measures AS (
                SELECT public.ST_Area(public.ST_UnaryUnion(public.ST_Collect(piece) FILTER (WHERE verified)))::numeric
                           AS verified_m2,
                       public.ST_Area(public.ST_UnaryUnion(public.ST_Collect(piece)))::numeric AS classified_m2
                FROM matches WHERE (SELECT total FROM counts) <= 1000
            ), items AS (
                SELECT m.*, fields.land_user, fields.land_type, fields.evidence
                FROM matches m
                CROSS JOIN LATERAL (
                    SELECT CASE WHEN count(DISTINCT attribute.value) FILTER (WHERE spec.code = 'REGISTER_LAND_USER') = 1
                                THEN min(attribute.value #>> '{}') FILTER (WHERE spec.code = 'REGISTER_LAND_USER') END AS land_user,
                           CASE WHEN count(DISTINCT attribute.value) FILTER (WHERE spec.code = 'REGISTER_CURRENT_LAND_TYPE') = 1
                                THEN min(attribute.value #>> '{}') FILTER (WHERE spec.code = 'REGISTER_CURRENT_LAND_TYPE') END AS land_type,
                           coalesce(jsonb_agg(DISTINCT jsonb_build_object('linkId', link.id, 'attributeId', attribute.id, 'field', spec.code))
                               FILTER (WHERE link.id IS NOT NULL), '[]'::jsonb) AS evidence
                    FROM hlas.current_verified_parcel_attributes attribute
                    JOIN hlas.attribute_definitions spec ON spec.id = attribute.definition_id
                    LEFT JOIN hlas.evidence_links link ON link.attribute_record_id = attribute.id
                        AND link.status = 'VERIFIED' AND link.relation_type = 'SUPPORTS'
                        AND EXISTS (SELECT 1 FROM hlas.source_regions r JOIN hlas.source_files f ON f.id = r.source_file_id
                            JOIN hlas.dataset_sources registered ON registered.source_file_id = f.id
                            WHERE r.id = link.source_region_id AND r.locator_type <> 'FILE' AND f.document_status = 'REVIEWED'
                            AND registered.dataset_version_id = :version AND registered.source_role IN ('ORIGINAL','LEGAL_DECISION'))
                    WHERE m.kind = 'PARCEL' AND m.verified AND attribute.parcel_version_id = m.id
                      AND spec.code IN ('REGISTER_LAND_USER','REGISTER_CURRENT_LAND_TYPE')
                      AND attribute.assertion_type = 'DOCUMENT_RECORDED'
                ) fields
                WHERE m.area_m2 > 0 AND (SELECT total FROM counts) <= 1000
            )
            SELECT jsonb_build_object(
                'status', CASE WHEN counts.total > 1000 THEN 'LIMIT_EXCEEDED'
                               WHEN covered.incomplete OR counts.review > 0 THEN 'PARTIAL' ELSE 'ANALYZED' END,
                'targetAreaM2', covered.area,
                'outsideAreaM2', public.ST_Area(public.ST_Difference(covered.shape, covered.inside))::numeric,
                'unclassifiedAreaM2', CASE WHEN counts.total <= 1000 THEN
                    greatest(0, public.ST_Area(covered.inside)::numeric - coalesce(measures.classified_m2, 0)) END,
                'verifiedUnionAreaM2', CASE WHEN counts.total <= 1000 THEN coalesce(measures.verified_m2, 0) END,
                'reviewCount', counts.review,
                'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'id', items.id, 'kind', items.kind, 'sheetNumber', items.sheet_number,
                    'parcelNumber', items.parcel_number, 'landUser', items.land_user,
                    'landCode', coalesce(items.code, items.land_type),
                    'areaM2', items.area_m2, 'percent', items.area_m2 * 100 / covered.area,
                    'geometry', public.ST_AsGeoJSON(public.ST_Transform(items.piece, 4326), 15, 0)::jsonb,
                    'state', CASE WHEN items.verified THEN 'VERIFIED' ELSE 'REVIEW' END,
                    'source', CASE WHEN items.verified THEN jsonb_build_object(
                        'fileId', items.file_id, 'name', items.original_name,
                        'regionId', items.source_region_id, 'locatorType', items.locator_type, 'locator', items.locator) END,
                    'attributeEvidence', items.evidence) ORDER BY items.kind, items.id) FROM items), '[]'::jsonb)
            )::text FROM covered CROSS JOIN counts CROSS JOIN measures
            """;
}
