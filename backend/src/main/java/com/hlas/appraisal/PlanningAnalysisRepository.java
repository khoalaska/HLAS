package com.hlas.appraisal;

import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;
import tools.jackson.databind.json.JsonMapper;

import static com.hlas.appraisal.PlanningAnalysisDtos.*;

@Repository
class PlanningAnalysisRepository {
    private final JdbcClient jdbc;
    private final JsonMapper json;

    PlanningAnalysisRepository(JdbcClient jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    Optional<Target> findTarget(UUID owner, UUID caseId) {
        return jdbc.sql("""
                SELECT revision, current_input_id FROM hlas.appraisal_cases
                WHERE id = :id AND owner_id = :owner
                """).param("id", caseId).param("owner", owner)
                .query((row, index) -> new Target(row.getLong("revision"), row.getObject("current_input_id", UUID.class)))
                .optional();
    }

    Optional<GroupAnalysis> analyze(UUID input, Group group, UUID version) {
        return analyzeGeometry(input, null, null, group, version);
    }

    Optional<GroupAnalysis> analyzeWorking(UUID origin, String sourceEwkt, Group group, UUID version) {
        return analyzeGeometry(null, origin, sourceEwkt, group, version);
    }

    private Optional<GroupAnalysis> analyzeGeometry(UUID input, UUID origin, String ewkt, Group group, UUID version) {
        return jdbc.sql(ANALYSIS_SQL).param("input", input).param("origin", origin).param("ewkt", ewkt)
                .param("group", group.name()).param("version", version)
                .param("datasetType", "PLANNING").param("coverageKey", "planning_coverage")
                .query((row, index) -> json.readValue(row.getString(1), GroupAnalysis.class)).optional();
    }

    record Target(long revision, UUID inputId) {}

    // Vùng phủ là polygon đã duyệt kèm nguồn riêng, độc lập với các vùng quy hoạch đem giao cắt.
    static final String COVERAGE_SQL = """
            WITH input_geometry AS MATERIALIZED (
                SELECT source_geometry, dataset_version_id, srid
                FROM hlas.case_inputs WHERE id = CAST(:input AS uuid)
                UNION ALL
                SELECT public.ST_GeomFromEWKT(CAST(:ewkt AS text)), dataset.id, dataset.srid
                FROM hlas.dataset_versions dataset WHERE dataset.id = CAST(:origin AS uuid)
            ), parcel AS MATERIALIZED (
                SELECT input.source_geometry AS shape, input.srid,
                       origin.quality_metadata, origin.area_calculation_approved,
                       CASE WHEN NOT public.ST_IsEmpty(input.source_geometry) AND public.ST_IsValid(input.source_geometry)
                             AND public.ST_SRID(input.source_geometry) = input.srid
                            THEN public.ST_Area(input.source_geometry)::numeric END AS area
                FROM input_geometry input
                JOIN hlas.dataset_versions origin ON origin.id = input.dataset_version_id AND origin.srid = input.srid
                WHERE origin.status = 'PUBLISHED'
                  AND origin.crs_verified_by IS NOT NULL AND origin.crs_verified_at IS NOT NULL
            ), requested AS MATERIALIZED (
                SELECT version.id, dataset.name || ' · v' || version.version_number AS label,
                       parcel.srid, parcel.shape, parcel.area,
                       CASE WHEN metadata.coverage #>> '{geometry,type}' = 'Polygon'
                            THEN jsonb_build_array(metadata.coverage #> '{geometry,coordinates}')
                            ELSE metadata.coverage #> '{geometry,coordinates}' END AS polygons
                FROM parcel
                JOIN hlas.dataset_versions version ON version.id = :version AND version.srid = parcel.srid
                JOIN hlas.datasets dataset ON dataset.id = version.dataset_id
                CROSS JOIN LATERAL (SELECT version.quality_metadata -> CAST(:coverageKey AS text) AS coverage) metadata
                JOIN hlas.source_regions region ON region.id = CASE
                    WHEN metadata.coverage ->> 'sourceRegionId' ~ '^[a-fA-F0-9-]{36}$'
                     AND pg_input_is_valid(metadata.coverage ->> 'sourceRegionId', 'uuid')
                    THEN (metadata.coverage ->> 'sourceRegionId')::uuid END
                JOIN hlas.source_files file ON file.id = region.source_file_id
                JOIN hlas.dataset_sources registration ON registration.source_file_id = file.id
                  AND registration.dataset_version_id = version.id AND registration.source_role = 'ORIGINAL'
                JOIN hlas.users verifier ON verifier.id = CASE
                    WHEN metadata.coverage ->> 'verifiedBy' ~ '^[a-fA-F0-9-]{36}$'
                     AND pg_input_is_valid(metadata.coverage ->> 'verifiedBy', 'uuid')
                    THEN (metadata.coverage ->> 'verifiedBy')::uuid END
                WHERE dataset.code = :group AND dataset.dataset_type = :datasetType AND version.status = 'PUBLISHED'
                  AND version.crs_verified_by IS NOT NULL AND version.crs_verified_at IS NOT NULL
                  AND metadata.coverage -> 'complete' = 'true'::jsonb
                  AND jsonb_typeof(metadata.coverage -> 'reference') = 'string'
                  AND btrim(metadata.coverage ->> 'reference') <> ''
                  AND metadata.coverage -> 'srid' = to_jsonb(version.srid)
                  AND metadata.coverage #>> '{geometry,type}' IN ('Polygon', 'MultiPolygon')
                  AND jsonb_typeof(metadata.coverage #> '{geometry,coordinates}') = 'array'
                  AND file.scope_type = 'BASE' AND file.file_kind = 'ORIGINAL' AND file.document_status = 'REVIEWED'
                  AND region.locator_type <> 'FILE'
                  AND NOT EXISTS (
                      SELECT 1 FROM hlas.dataset_sources registration
                      JOIN hlas.source_files source ON source.id = registration.source_file_id
                      WHERE registration.dataset_version_id = version.id AND source.document_status <> 'REVIEWED'
                  )
                  AND parcel.area > 0 AND parcel.area < 'Infinity'::numeric
                  AND hlas.parcel_area_rejection_reason(parcel.srid, parcel.area_calculation_approved,
                      parcel.quality_metadata, parcel.srid, parcel.shape, parcel.area) IS NULL
                  AND hlas.parcel_area_rejection_reason(version.srid, version.area_calculation_approved,
                      version.quality_metadata, parcel.srid, parcel.shape, parcel.area) IS NULL
            ), polygon_parts AS MATERIALIZED (
                SELECT part.ordinality AS part_number,
                       CASE WHEN jsonb_typeof(part.value) = 'array' THEN part.value ELSE '[]'::jsonb END AS rings,
                       requested.srid
                FROM requested
                CROSS JOIN LATERAL jsonb_array_elements(requested.polygons) WITH ORDINALITY part(value, ordinality)
            ), vertices AS MATERIALIZED (
                SELECT part_number, ring.ordinality AS ring_number, vertex.ordinality AS point_number,
                    CASE WHEN CASE WHEN jsonb_typeof(vertex.value) = 'array'
                                        THEN jsonb_array_length(vertex.value) = 2 ELSE false END
                          AND jsonb_typeof(vertex.value -> 0) = 'number'
                          AND jsonb_typeof(vertex.value -> 1) = 'number'
                          AND pg_input_is_valid(vertex.value ->> 0, 'double precision')
                          AND pg_input_is_valid(vertex.value ->> 1, 'double precision')
                         THEN public.ST_Point((vertex.value ->> 0)::double precision,
                                              (vertex.value ->> 1)::double precision, srid) END AS point
                FROM polygon_parts
                CROSS JOIN LATERAL jsonb_array_elements(rings) WITH ORDINALITY ring(value, ordinality)
                CROSS JOIN LATERAL jsonb_array_elements(
                    CASE WHEN jsonb_typeof(ring.value) = 'array' THEN ring.value ELSE '[]'::jsonb END
                ) WITH ORDINALITY vertex(value, ordinality)
            ), rings AS MATERIALIZED (
                SELECT part_number, ring_number, CASE WHEN count(*) >= 4 AND count(point) = count(*)
                    THEN public.ST_MakeLine(array_agg(point ORDER BY point_number)) END AS line
                FROM vertices GROUP BY part_number, ring_number
            ), footprints AS MATERIALIZED (
                SELECT parts.part_number,
                    CASE WHEN jsonb_array_length(parts.rings) > 0
                         AND count(*) FILTER (WHERE public.ST_IsRing(rings.line)) = jsonb_array_length(parts.rings)
                    THEN public.ST_MakePolygon((array_agg(rings.line ORDER BY ring_number))[1],
                         coalesce(array_agg(rings.line ORDER BY ring_number) FILTER (WHERE ring_number > 1),
                                  ARRAY[]::public.geometry[])) END AS shape
                FROM polygon_parts parts LEFT JOIN rings ON rings.part_number = parts.part_number
                GROUP BY parts.part_number, parts.rings
            ), coverage AS MATERIALIZED (
                SELECT requested.*, footprint.shape AS footprint
                FROM requested
                CROSS JOIN LATERAL (
                    SELECT public.ST_Collect(shape) AS shape
                    FROM footprints HAVING count(shape) = jsonb_array_length(requested.polygons)
                ) footprint
            )
            """;

    private static final String ANALYSIS_SQL = COVERAGE_SQL + """
            , eligible AS MATERIALIZED (
                SELECT * FROM coverage
                WHERE CASE WHEN public.ST_SRID(footprint) = srid AND public.ST_NDims(footprint) = 2
                    AND public.GeometryType(footprint) IN ('POLYGON', 'MULTIPOLYGON')
                    AND NOT public.ST_IsEmpty(footprint) AND public.ST_IsValid(footprint)
                    THEN public.ST_Covers(footprint, shape) ELSE false END
            ), candidates AS MATERIALIZED (
                SELECT zone.id, zone.land_use_code, zone.geometry, region.id AS region_id,
                       file.id AS file_id, region.locator_type, region.locator,
                       (zone.land_use_code IS NOT NULL AND file.file_kind = 'ORIGINAL'
                         AND file.document_status = 'REVIEWED' AND file.scope_type = 'BASE'
                         AND region.locator_type <> 'FILE' AND EXISTS (
                             SELECT 1 FROM hlas.dataset_sources registration
                             WHERE registration.dataset_version_id = eligible.id
                               AND registration.source_file_id = file.id AND registration.source_role = 'ORIGINAL'
                         )) IS TRUE AS usable
                FROM eligible
                JOIN hlas.planning_zones zone ON zone.dataset_version_id = eligible.id AND zone.geometry && eligible.shape
                LEFT JOIN hlas.source_regions region ON region.id = zone.source_region_id
                LEFT JOIN hlas.source_files file ON file.id = region.source_file_id
                WHERE public.ST_Intersects(zone.geometry, eligible.shape)
            ), ready AS MATERIALIZED (
                SELECT * FROM eligible WHERE NOT EXISTS (SELECT 1 FROM candidates WHERE NOT usable)
            ), pieces AS MATERIALIZED (
                SELECT candidates.*, ready.id AS version_id, public.ST_Intersection(geometry, ready.shape) AS piece
                FROM candidates CROSS JOIN ready
            ), groups AS MATERIALIZED (
                SELECT land_use_code, public.ST_UnaryUnion(public.ST_Collect(piece)) AS shape,
                    jsonb_agg(jsonb_build_object('kind', 'MAP', 'position',
                        jsonb_build_object('datasetVersionId', version_id, 'featureId', id)) ORDER BY id) AS evidence
                FROM pieces GROUP BY land_use_code
            ), code_conflicts AS MATERIALIZED (
                SELECT first.land_use_code AS first_code, second.land_use_code AS second_code,
                       public.ST_Area(public.ST_Intersection(first.shape, second.shape))::numeric AS area
                FROM groups first JOIN groups second ON first.land_use_code < second.land_use_code
                    AND first.shape && second.shape
            )
            SELECT jsonb_build_object(
                'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'id', land_use_code, 'landUseCode', land_use_code,
                    'intersectionAreaM2', public.ST_Area(groups.shape)::numeric,
                    'intersectionPercent', public.ST_Area(groups.shape)::numeric * 100 / ready.area,
                    'sourceVersion', jsonb_build_object('id', ready.id, 'label', ready.label),
                    'evidence', evidence) ORDER BY land_use_code) FROM groups), '[]'::jsonb),
                'warnings', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'group', CAST(:group AS text), 'firstLandUseCode', first_code, 'secondLandUseCode', second_code,
                    'overlapAreaM2', code_conflicts.area) ORDER BY first_code, second_code)
                    FROM code_conflicts WHERE code_conflicts.area > 0), '[]'::jsonb),
                'mapPositions', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'datasetVersionId', version_id, 'featureId', id,
                    'geometry', public.ST_AsGeoJSON(public.ST_Transform(piece, 4326), 15, 0)::jsonb,
                    'cadSource', CASE WHEN locator_type = 'CAD_ENTITY' THEN jsonb_build_object(
                        'sourceFileId', file_id, 'sourceRegionId', region_id,
                        'entityHandles', locator -> 'entity_handles') END) ORDER BY id)
                    FROM pieces), '[]'::jsonb)
            )::text FROM ready
            """;
}
