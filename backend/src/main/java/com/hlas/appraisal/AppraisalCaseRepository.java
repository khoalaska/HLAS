package com.hlas.appraisal;

import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.CaseSummary;
import com.hlas.appraisal.AppraisalCaseDtos.CoordinateInput;
import com.hlas.appraisal.AppraisalCaseDtos.Declaration;
import com.hlas.appraisal.AppraisalCaseDtos.DeclarationField;
import com.hlas.appraisal.AppraisalCaseDtos.IntakeDetails;
import com.hlas.appraisal.AppraisalCaseDtos.ReviewDocument;
import com.hlas.appraisal.AppraisalCaseDtos.SaveCase;
import com.hlas.appraisal.AppraisalCaseDtos.ResumeStep;
import com.hlas.appraisal.AppraisalCaseDtos.SavedCoordinates;
import com.hlas.gis.MapDtos.AxisOrder;

@Repository
class AppraisalCaseRepository {
    private static final String SUMMARY_COLUMNS = """
            c.id, c.code, c.title, c.notes, c.sheet_number, c.parcel_number, c.status, c.revision,
            c.active_map_version_id, c.selected_parcel_version_id, c.created_at, c.updated_at,
            c.intake_details ->> 'applicantName' AS applicant_name, c.resume_step
            """;

    private final JdbcClient jdbc;
    private final JsonMapper json;

    AppraisalCaseRepository(JdbcClient jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    List<CaseSummary> list(UUID owner, String query, CaseStatus status, Instant updatedFrom, Instant updatedBefore,
                           PagePosition cursor, int limit) {
        String sql = "SELECT " + SUMMARY_COLUMNS + """
                FROM hlas.appraisal_cases c
                WHERE c.owner_id = :owner AND c.archived_at IS NULL
                  AND (CAST(:status AS varchar) IS NULL OR c.status = :status)
                  AND (CAST(:updatedFrom AS timestamptz) IS NULL OR c.updated_at >= :updatedFrom)
                  AND (CAST(:updatedBefore AS timestamptz) IS NULL OR c.updated_at < :updatedBefore)
                  AND (strpos(lower(c.code), :search) > 0
                    OR strpos(lower(c.title), :search) > 0
                    OR strpos(lower(coalesce(c.intake_details ->> 'applicantName', '')), :search) > 0
                    OR strpos(lower(concat_ws(' ', c.sheet_number, c.parcel_number)), :search) > 0
                    OR EXISTS (
                        SELECT 1 FROM (VALUES ('parcels1997'), ('parcels2014')) AS keys(name)
                        CROSS JOIN LATERAL jsonb_array_elements(CASE
                            WHEN jsonb_typeof(c.intake_details -> keys.name) = 'array'
                            THEN c.intake_details -> keys.name ELSE '[]'::jsonb END) AS refs(item)
                        WHERE strpos(lower(concat_ws(' ', item ->> 'sheetNumber', item ->> 'parcelNumber')), :search) > 0
                    ))
                """;
        if (cursor != null) {
            sql += " AND (c.created_at, c.id) < (:before, :cursorId)";
        }

        var statement = jdbc.sql(sql + " ORDER BY c.created_at DESC, c.id DESC LIMIT :limit")
                .param("owner", owner).param("status", status == null ? null : status.name())
                .param("search", query).param("limit", limit)
                .param("updatedFrom", updatedFrom == null ? null : OffsetDateTime.ofInstant(updatedFrom, java.time.ZoneOffset.UTC))
                .param("updatedBefore", updatedBefore == null ? null : OffsetDateTime.ofInstant(updatedBefore, java.time.ZoneOffset.UTC));
        if (cursor != null) {
            statement.param("before", cursor.createdAt()).param("cursorId", cursor.id());
        }
        return statement.query((rs, row) -> summary(rs)).list();
    }

    Optional<PagePosition> position(UUID owner, UUID cursor) {
        return jdbc.sql("""
                SELECT created_at FROM hlas.appraisal_cases WHERE id = :id AND owner_id = :owner
                """).param("id", cursor).param("owner", owner)
                .query((rs, row) -> new PagePosition(cursor, rs.getObject("created_at", OffsetDateTime.class)))
                .optional();
    }

    Optional<StoredCase> find(UUID owner, UUID id, boolean lock) {
        String sql = "SELECT " + SUMMARY_COLUMNS + """
                , c.current_input_id, map.status AS map_status, parcel.dataset_version_id AS parcel_map_version_id,
                  parcel.parcel_number AS selected_number, sheet.sheet_number AS selected_sheet,
                  c.intake_details::text AS intake_details, c.coordinate_draft
                FROM hlas.appraisal_cases c
                LEFT JOIN hlas.dataset_versions map ON map.id = c.active_map_version_id
                LEFT JOIN hlas.parcel_versions parcel ON parcel.id = c.selected_parcel_version_id
                LEFT JOIN hlas.map_sheets sheet ON sheet.id = parcel.map_sheet_id AND sheet.dataset_version_id = parcel.dataset_version_id
                WHERE c.id = :id AND c.owner_id = :owner AND c.archived_at IS NULL
                """;
        if (lock) {
            sql += " FOR UPDATE OF c";
        }
        return jdbc.sql(sql).param("id", id).param("owner", owner)
                .query((rs, row) -> new StoredCase(summary(rs), uuid(rs, "current_input_id"),
                        uuid(rs, "parcel_map_version_id"), rs.getString("selected_sheet"),
                        rs.getString("selected_number"), rs.getString("map_status"),
                        readIntake(rs.getString("intake_details")), rs.getString("coordinate_draft"))).optional();
    }

    UUID insert(UUID owner, SaveCase input) {
        return params(jdbc.sql("""
                INSERT INTO hlas.appraisal_cases
                    (owner_id, title, notes, sheet_number, parcel_number, status, active_map_version_id,
                     selected_parcel_version_id, intake_details, resume_step, coordinate_draft)
                VALUES (:owner, :title, :notes, :sheet, :parcel, :status, :map, :selected, CAST(:intake AS jsonb), :resume, :coordinateDraft)
                RETURNING id
                """), input).param("owner", owner).query(UUID.class).single();
    }

    boolean update(UUID owner, UUID id, SaveCase input, UUID inputId) {
        return params(jdbc.sql("""
                UPDATE hlas.appraisal_cases
                   SET title = :title, notes = :notes, sheet_number = :sheet, parcel_number = :parcel,
                       status = :status, revision = revision + 1, active_map_version_id = :map,
                       selected_parcel_version_id = :selected, current_input_id = :input, updated_at = now(),
                       intake_details = coalesce(CAST(:intake AS jsonb), intake_details),
                       resume_step = coalesce(:resume, resume_step),
                       coordinate_draft = CASE WHEN CAST(:resume AS varchar) IS NULL THEN coordinate_draft ELSE :coordinateDraft END
                 WHERE id = :id AND owner_id = :owner AND revision = :revision AND archived_at IS NULL
                """), input).param("input", inputId).param("id", id).param("owner", owner)
                .param("revision", input.revision()).update() == 1;
    }

    boolean archive(UUID owner, UUID id, long revision) {
        return jdbc.sql("""
                UPDATE hlas.appraisal_cases
                   SET archived_at = now(), archived_by = :owner,
                       revision = revision + 1, updated_at = now()
                 WHERE id = :id AND owner_id = :owner AND revision = :revision AND archived_at IS NULL
                """).param("owner", owner).param("id", id).param("revision", revision).update() == 1;
    }

    void attachFirstInput(UUID owner, UUID id, UUID inputId) {
        jdbc.sql("""
                UPDATE hlas.appraisal_cases SET current_input_id = :input WHERE id = :id AND owner_id = :owner
                """).param("input", inputId).param("id", id).param("owner", owner).update();
    }

    boolean lockPublishedMap(UUID mapId) {
        return jdbc.sql("""
                SELECT id FROM hlas.dataset_versions WHERE id = :id AND status = 'PUBLISHED' FOR SHARE
                """).param("id", mapId).query(UUID.class).optional().isPresent();
    }

    Optional<UUID> lockPublishedParcelVersion(UUID parcelId) {
        return jdbc.sql("""
                SELECT v.id FROM hlas.parcel_versions p JOIN hlas.dataset_versions v ON v.id = p.dataset_version_id
                WHERE p.id = :id AND v.status = 'PUBLISHED'
                FOR SHARE OF v
                """).param("id", parcelId).query(UUID.class).optional();
    }

    Optional<DocumentSource> source(UUID caseId, UUID regionId) {
        return jdbc.sql("""
                SELECT d.id, d.source_file_id
                FROM hlas.case_documents d
                JOIN hlas.source_regions r ON r.source_file_id = d.source_file_id
                JOIN hlas.source_files f ON f.id = d.source_file_id
                WHERE d.case_id = :caseId AND r.id = :regionId AND f.document_status <> 'REVOKED'
                FOR SHARE OF f
                """).param("caseId", caseId).param("regionId", regionId)
                .query((rs, row) -> new DocumentSource(uuid(rs, "id"), uuid(rs, "source_file_id"))).optional();
    }

    UUID appendInput(UUID id, UUID owner, CoordinateInput input, String ewkt, String displayGeoJson,
                     DocumentSource source) {
        return jdbc.sql("""
                INSERT INTO hlas.case_inputs
                    (case_id, version, dataset_version_id, srid, axis_order, original_points,
                     source_geometry, display_geometry, source_document_id, source_file_id, source_region_id, created_by)
                VALUES (:caseId, (SELECT coalesce(max(version), 0) + 1 FROM hlas.case_inputs WHERE case_id = :caseId),
                        :datasetVersionId, :srid, :axisOrder, CAST(:points AS jsonb),
                        public.ST_GeomFromEWKT(:source), public.ST_SetSRID(public.ST_GeomFromGeoJSON(:display), 4326),
                        :document, :file, :region, :owner)
                RETURNING id
                """).param("caseId", id).param("datasetVersionId", input.datasetVersionId()).param("srid", input.srid())
                .param("axisOrder", input.axisOrder().name()).param("points", json.writeValueAsString(input.points()))
                .param("source", ewkt).param("display", displayGeoJson)
                .param("document", source == null ? null : source.documentId())
                .param("file", source == null ? null : source.fileId()).param("region", input.sourceRegionId())
                .param("owner", owner).query(UUID.class).single();
    }

    SavedCoordinates readInput(UUID caseId, UUID inputId) {
        return jdbc.sql("""
                SELECT id, version, dataset_version_id, srid, axis_order, original_points::text,
                       source_region_id, public.ST_AsGeoJSON(display_geometry, 17, 0) AS display
                FROM hlas.case_inputs WHERE id = :input AND case_id = :caseId
                """).param("input", inputId).param("caseId", caseId)
                .query((rs, row) -> new SavedCoordinates(uuid(rs, "id"), rs.getInt("version"),
                        uuid(rs, "dataset_version_id"), rs.getInt("srid"), AxisOrder.valueOf(rs.getString("axis_order")),
                        json.readValue(rs.getString("original_points"), new TypeReference<List<List<Double>>>() {}),
                        uuid(rs, "source_region_id"), json.readTree(rs.getString("display")))).single();
    }

    Map<DeclarationField, Declaration> declarations(UUID caseId) {
        Map<DeclarationField, Declaration> result = new EnumMap<>(DeclarationField.class);
        jdbc.sql("""
                SELECT d.field_key, d.text_value, d.area_m2, d.source_region_id,
                       CASE WHEN f.document_status <> 'REVOKED' THEN d.source_document_id END AS document_id
                FROM hlas.case_declared_fields d
                LEFT JOIN hlas.source_files f ON f.id = d.source_file_id
                WHERE d.case_id = :caseId
                """).param("caseId", caseId).query((rs, row) -> {
                    var field = DeclarationField.valueOf(rs.getString("field_key"));
                    var area = rs.getBigDecimal("area_m2");
                    String value = area == null ? rs.getString("text_value") : area.toPlainString();
                    return Map.entry(field, new Declaration(value, uuid(rs, "source_region_id"), uuid(rs, "document_id")));
                }).list().forEach(entry -> result.put(entry.getKey(), entry.getValue()));
        return result;
    }

    void saveDeclaration(UUID caseId, DeclarationField field, String text, BigDecimal area,
                         UUID regionId, DocumentSource source) {
        jdbc.sql("""
                INSERT INTO hlas.case_declared_fields
                    (case_id, field_key, text_value, area_m2, source_document_id, source_file_id, source_region_id)
                VALUES (:caseId, :field, :text, :area, :document, :file, :region)
                ON CONFLICT (case_id, field_key) DO UPDATE
                   SET text_value = EXCLUDED.text_value, area_m2 = EXCLUDED.area_m2,
                       source_document_id = EXCLUDED.source_document_id, source_file_id = EXCLUDED.source_file_id,
                       source_region_id = EXCLUDED.source_region_id
                """).param("caseId", caseId).param("field", field.name()).param("text", text).param("area", area)
                .param("document", source == null ? null : source.documentId())
                .param("file", source == null ? null : source.fileId()).param("region", regionId).update();
    }

    void deleteDeclaration(UUID caseId, DeclarationField field) {
        jdbc.sql("DELETE FROM hlas.case_declared_fields WHERE case_id = :caseId AND field_key = :field")
                .param("caseId", caseId).param("field", field.name()).update();
    }

    void event(UUID id, UUID actor, String event, long revision) {
        jdbc.sql("""
                INSERT INTO hlas.appraisal_case_events (case_id, actor_id, event_type, case_revision)
                VALUES (:id, :actor, :event, :revision)
                """).param("id", id).param("actor", actor).param("event", event)
                .param("revision", revision).update();
    }

    private JdbcClient.StatementSpec params(JdbcClient.StatementSpec statement, SaveCase input) {
        return statement.param("title", input.title()).param("notes", input.notes()).param("sheet", input.sheetNumber())
                .param("parcel", input.parcelNumber()).param("status", input.status().name())
                .param("map", input.activeMapVersionId()).param("selected", input.selectedParcelVersionId())
                .param("intake", input.intake() == null ? null : json.writeValueAsString(input.intake()))
                .param("resume", input.resumeStep() == null ? null : input.resumeStep().name())
                .param("coordinateDraft", input.coordinateDraft());
    }

    List<ReviewDocument> reviewDocuments(UUID caseId) {
        return jdbc.sql("""
                SELECT * FROM (
                    SELECT DISTINCT ON (run.document_id) run.document_id, run.case_revision, run.original_batches,
                           source.original_name, source.page_count
                    FROM hlas.case_document_ocr_runs run
                    JOIN hlas.source_files source ON source.id = run.source_file_id
                    WHERE run.case_id = :caseId AND source.document_status <> 'REVOKED'
                    ORDER BY run.document_id, run.case_revision DESC
                ) latest
                ORDER BY case_revision DESC, document_id
                LIMIT 8
                """).param("caseId", caseId).query((row, index) -> {
            UUID documentId = uuid(row, "document_id");
            JsonNode batches = json.readTree(row.getString("original_batches"));
            int completed = 0;
            for (JsonNode batch : batches) {
                if (!(batch instanceof ObjectNode object)) continue;
                // Bản nháp chỉ nhận ứng viên và locator. Giữ transcript gốc trong lịch sử.
                java.util.Set<Integer> pagesRead = new java.util.HashSet<>();
                for (JsonNode page : object.path("pageReadings")) {
                    pagesRead.add(page.path("page").asInt());
                    if (page instanceof ObjectNode reading) reading.remove("originalText");
                }
                completed += pagesRead.size();
                object.put("documentId", documentId.toString());
                for (JsonNode finding : object.path("fields")) {
                    for (JsonNode candidate : finding.path("candidates")) {
                        if (candidate instanceof ObjectNode entry) entry.put("documentId", documentId.toString());
                    }
                }
            }
            int pages = row.getInt("page_count");
            return new ReviewDocument(documentId, row.getString("original_name"), pages,
                    completed, row.getLong("case_revision"), batches);
        }).list();
    }

    private IntakeDetails readIntake(String value) {
        return value == null ? null : json.readValue(value, IntakeDetails.class);
    }

    private CaseSummary summary(ResultSet rs) throws SQLException {
        String resume = rs.getString("resume_step");
        return new CaseSummary(uuid(rs, "id"), rs.getString("code"), rs.getString("title"), rs.getString("notes"),
                rs.getString("sheet_number"), rs.getString("parcel_number"), CaseStatus.valueOf(rs.getString("status")),
                rs.getLong("revision"), uuid(rs, "active_map_version_id"), uuid(rs, "selected_parcel_version_id"),
                instant(rs, "created_at"), instant(rs, "updated_at"), rs.getString("applicant_name"),
                resume == null ? null : ResumeStep.valueOf(resume));
    }

    private UUID uuid(ResultSet rs, String name) throws SQLException {
        return rs.getObject(name, UUID.class);
    }

    private Instant instant(ResultSet rs, String name) throws SQLException {
        return rs.getObject(name, OffsetDateTime.class).toInstant();
    }

    record PagePosition(UUID id, OffsetDateTime createdAt) {}
    record StoredCase(CaseSummary summary, UUID inputId, UUID parcelMapVersionId,
                      String selectedSheet, String selectedNumber, String mapStatus, IntakeDetails intake, String coordinateDraft) {}
    record DocumentSource(UUID documentId, UUID fileId) {}
}
