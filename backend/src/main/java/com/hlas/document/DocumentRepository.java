package com.hlas.document;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.ai.TemporaryAppraisalSessionService.PendingPdf;
import com.hlas.document.DocumentDtos.CaseDocument;
import com.hlas.document.DocumentDtos.Evidence;
import com.hlas.document.DocumentDtos.Region;
import com.hlas.document.DocumentDtos.RegionRequest;
import com.hlas.document.DocumentStorage.StagedUpload;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

@Repository
public class DocumentRepository {
    private static final String CASE_DOCUMENT_SELECT = """
            SELECT document.id, document.provider, document.created_at, source.id AS source_file_id,
                   source.original_name, source.storage_key, source.mime_type, source.size_bytes,
                   source.document_type, source.page_count
            FROM hlas.case_documents document
            JOIN hlas.appraisal_cases appraisal ON appraisal.id = document.case_id
            JOIN hlas.source_files source ON source.id = document.source_file_id
            WHERE appraisal.id = ? AND appraisal.owner_id = ? AND appraisal.archived_at IS NULL
              AND source.scope_type = 'CASE' AND source.file_kind = 'ORIGINAL'
              AND source.document_status <> 'REVOKED'
            """;

    @Value("${hlas.document.storage-root:}")
    private String configuredRoot;
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;

    DocumentRepository(JdbcTemplate jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    public void requireCase(UUID caseId, UUID ownerId) {
        boolean owned = Boolean.TRUE.equals(jdbc.queryForObject("""
                SELECT EXISTS (SELECT 1 FROM hlas.appraisal_cases WHERE id = ? AND owner_id = ? AND archived_at IS NULL)
                """, Boolean.class, caseId, ownerId));
        if (!owned) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
    }

    long lockEditableCase(UUID caseId, UUID ownerId) {
        return jdbc.query("""
                SELECT status, revision FROM hlas.appraisal_cases
                WHERE id = ? AND owner_id = ? AND archived_at IS NULL
                FOR UPDATE
                """, (row, index) -> {
                    if ("COMPLETED".equals(row.getString("status"))) {
                        throw new ResponseStatusException(HttpStatus.CONFLICT);
                    }
                    return row.getLong("revision");
                }, caseId, ownerId).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    List<CaseDocument> list(UUID caseId, UUID ownerId) {
        return jdbc.query(CASE_DOCUMENT_SELECT + " ORDER BY document.created_at DESC, document.id",
                (row, index) -> mapCaseDocument(row).document(), caseId, ownerId);
    }

    SavedDocument findDocument(UUID caseId, UUID documentId, UUID ownerId) {
        return jdbc.query(CASE_DOCUMENT_SELECT + " AND document.id = ?",
                (row, index) -> mapCaseDocument(row), caseId, ownerId, documentId).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    SavedDocument lockDocument(UUID caseId, UUID documentId, UUID ownerId) {
        return jdbc.query(CASE_DOCUMENT_SELECT + " AND document.id = ? FOR SHARE OF source",
                (row, index) -> mapCaseDocument(row), caseId, ownerId, documentId).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    CaseDocument insertDocument(UUID caseId, UUID actorId, String type, String provider, StagedUpload upload) {
        UUID sourceId = jdbc.queryForObject("""
                INSERT INTO hlas.source_files
                    (original_name, storage_key, mime_type, size_bytes, sha256, document_type,
                     file_kind, scope_type, page_count, created_by)
                VALUES (?, ?, ?, ?, ?, ?, 'ORIGINAL', 'CASE', ?, ?)
                RETURNING id
                """, UUID.class, upload.originalName(), upload.storageKey(), upload.mediaType(), upload.sizeBytes(),
                upload.sha256(), type, upload.pageCount(), actorId);

        return jdbc.queryForObject("""
                INSERT INTO hlas.case_documents (case_id, source_file_id, provider, created_by)
                VALUES (?, ?, ?, ?)
                RETURNING id, created_at
                """, (row, index) -> new CaseDocument(row.getObject("id", UUID.class), upload.originalName(),
                upload.mediaType(), upload.sizeBytes(), type, provider, upload.pageCount(),
                row.getObject("created_at", OffsetDateTime.class)), caseId, sourceId, provider, actorId);
    }

    public void lockForPdfImport(UUID caseId, UUID owner, long revision) {
        if (lockEditableCase(caseId, owner) != revision) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Hồ sơ đã thay đổi.");
        }
    }

    public ArchivedPdf archivePdf(UUID caseId, UUID owner, PendingPdf pdf) {
        String byHash = CASE_DOCUMENT_SELECT + " AND source.sha256 = ? ORDER BY document.created_at, document.id LIMIT 1";
        var existing = jdbc.query(byHash, (row, index) -> mapCaseDocument(row), caseId, owner, pdf.sha256());
        if (!existing.isEmpty()) {
            SavedDocument reusable = existing.getFirst();
            return new ArchivedPdf(reusable.document().id(), reusable.sourceId(), pdf.mediaType());
        }
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Archiving requires a transaction");
        }
        Path root = approvedStorageRoot();
        Path copy = null;
        String extension = switch (pdf.mediaType()) {
            case DocumentStorage.PDF -> ".pdf";
            case DocumentStorage.PNG -> ".png";
            case DocumentStorage.JPEG -> ".jpg";
            default -> throw new IllegalArgumentException("Unsupported working document");
        };
        String key = UUID.randomUUID() + extension;
        Integer pageCount = DocumentStorage.PDF.equals(pdf.mediaType()) ? pdf.pageCount() : null;
        try {
            copy = Files.createTempFile(root, ".hlas-archive-", ".tmp");
            Files.copy(pdf.path(), copy, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            try (var staged = new StagedUpload(copy, root.resolve(key), key, pdf.name(),
                    pdf.mediaType(), pdf.size(), pdf.sha256(), pageCount)) {
                String documentType = pageCount == null ? "Ảnh hồ sơ" : "PDF hồ sơ";
                CaseDocument document = insertDocument(caseId, owner, documentType, "Chuyên viên tải lên", staged);
                SavedDocument stored = findDocument(caseId, document.id(), owner);
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override
                    public void afterCompletion(int status) {
                        if (status == STATUS_ROLLED_BACK) staged.discardPromoted();
                    }
                });
                staged.promote();
                return new ArchivedPdf(stored.document().id(), stored.sourceId(), pdf.mediaType());
            }
        } catch (IOException failure) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Không lưu được tài liệu vào hồ sơ.");
        } finally {
            if (copy != null) removeArchiveCopy(copy);
        }
    }

    public UUID archiveWorkingRegion(ArchivedPdf document, UUID owner, JsonNode locator, String method) {
        String locatorType = DocumentStorage.PDF.equals(document.mediaType()) ? "PDF_REGION" : "IMAGE_REGION";
        String location = json.writeValueAsString(locator);
        var existing = jdbc.query("""
                SELECT id FROM hlas.source_regions
                WHERE source_file_id = ? AND locator_type = ? AND locator = CAST(? AS jsonb)
                ORDER BY created_at, id LIMIT 1
                """, (row, index) -> row.getObject("id", UUID.class), document.sourceId(), locatorType, location);
        if (!existing.isEmpty()) return existing.getFirst();
        return jdbc.queryForObject("""
                INSERT INTO hlas.source_regions (source_file_id, locator_type, locator, extraction_method, created_by)
                VALUES (?, ?, CAST(? AS jsonb), ?, ?) RETURNING id
                """, UUID.class, document.sourceId(), locatorType, location, "OCR".equals(method) ? "OCR" : "PARSER", owner);
    }

    private Path approvedStorageRoot() {
        try {
            Path path = Path.of(configuredRoot);
            if (!path.isAbsolute()) throw new IOException();
            Path normalized = path.normalize();
            Path root = normalized.toRealPath();
            Path application = Path.of("").toAbsolutePath().toRealPath();
            if (!root.equals(normalized) || !Files.isDirectory(root) || root.equals(root.getRoot())
                    || root.startsWith(application) || application.startsWith(root)) throw new IOException();
            for (Path ancestor = root; ancestor != null; ancestor = ancestor.getParent()) {
                if (Files.exists(ancestor.resolve(".git"), java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
                    throw new IOException();
                }
            }
            return root;
        } catch (IOException | java.nio.file.InvalidPathException failure) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Kho hồ sơ chưa được cấu hình.");
        }
    }

    private static void removeArchiveCopy(Path path) {
        try {
            Files.deleteIfExists(path);
        } catch (IOException failure) {
            org.slf4j.LoggerFactory.getLogger(DocumentRepository.class).warn("Chưa xóa được bản sao PDF đang chờ lưu.");
        }
    }

    public record ArchivedPdf(UUID documentId, UUID sourceId, String mediaType) {}

    List<Region> regions(UUID sourceId) {
        return jdbc.query("""
                SELECT id, locator_type, locator
                FROM hlas.source_regions WHERE source_file_id = ? ORDER BY created_at, id
                """, (row, index) -> mapRegion(row), sourceId);
    }

    Region insertRegion(UUID sourceId, UUID actorId, RegionRequest region) {
        return jdbc.queryForObject("""
                INSERT INTO hlas.source_regions (source_file_id, locator_type, locator, extraction_method, created_by)
                VALUES (?, ?, CAST(? AS jsonb), 'MANUAL', ?)
                RETURNING id, locator_type, locator
                """, (row, index) -> mapRegion(row), sourceId, region.locatorType(),
                json.writeValueAsString(region.locator()), actorId);
    }

    void recordEvent(UUID caseId, UUID actorId, String event, long revision) {
        jdbc.update("""
                INSERT INTO hlas.appraisal_case_events (case_id, actor_id, event_type, case_revision)
                VALUES (?, ?, ?, ?)
                """, caseId, actorId, event, revision);
    }

    List<BaseOriginal> unverifiedOriginals(String group) {
        return jdbc.query("""
                SELECT DISTINCT file.id, file.original_name, file.mime_type, file.size_bytes
                FROM hlas.source_files file
                JOIN hlas.dataset_sources source ON source.source_file_id = file.id
                JOIN hlas.dataset_versions version ON version.id = source.dataset_version_id
                JOIN hlas.datasets dataset ON dataset.id = version.dataset_id
                WHERE dataset.code = ? AND version.status = 'DRAFT' AND source.source_role = 'ORIGINAL'
                  AND file.file_kind = 'ORIGINAL' AND file.scope_type = 'BASE'
                  AND file.document_status <> 'REVOKED'
                ORDER BY file.original_name, file.id LIMIT 100
                """, (row, index) -> new BaseOriginal(row.getObject("id", UUID.class),
                row.getString("original_name"), row.getString("mime_type"), row.getLong("size_bytes")), group);
    }

    ResponseOriginal unverifiedOriginal(UUID id) {
        return jdbc.query("""
                SELECT file.storage_key, file.original_name, file.mime_type
                FROM hlas.source_files file
                WHERE file.id = ? AND file.file_kind = 'ORIGINAL' AND file.scope_type = 'BASE'
                  AND file.document_status <> 'REVOKED' AND EXISTS (
                    SELECT 1 FROM hlas.dataset_sources source
                    JOIN hlas.dataset_versions version ON version.id = source.dataset_version_id
                    JOIN hlas.datasets dataset ON dataset.id = version.dataset_id
                    WHERE source.source_file_id = file.id AND source.source_role = 'ORIGINAL'
                      AND version.status = 'DRAFT' AND dataset.code IN (
                         'CADASTRAL_1997', 'CADASTRAL_2014', 'GENERAL_PLANNING', 'ZONING_PLANNING', 'LAND_USE_PLANNING')
                  )
                """, (row, index) -> new ResponseOriginal(row.getString("storage_key"),
                row.getString("original_name"), row.getString("mime_type")), id).stream().findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    record BaseOriginal(UUID id, String filename, String mediaType, long sizeBytes) {}
    record ResponseOriginal(String storageKey, String filename, String mediaType) {}

    SavedEvidence findEvidence(UUID linkId) {
        return jdbc.query("""
                SELECT link.id, link.attribute_record_id, parcel.id AS parcel_version_id,
                       version.id AS dataset_version_id, source.original_name, source.mime_type,
                       source.size_bytes, source.storage_key, region.locator_type, region.locator, link.relation_type
                FROM hlas.evidence_links link
                JOIN hlas.current_verified_parcel_attributes attribute ON attribute.id = link.attribute_record_id
                JOIN hlas.parcel_versions parcel ON parcel.id = attribute.parcel_version_id
                JOIN hlas.dataset_versions version ON version.id = parcel.dataset_version_id
                JOIN hlas.source_regions region ON region.id = link.source_region_id
                JOIN hlas.source_files source ON source.id = region.source_file_id
                WHERE link.id = ? AND link.status = 'VERIFIED' AND version.status = 'PUBLISHED'
                  AND region.locator_type <> 'FILE' AND source.scope_type = 'BASE'
                  AND source.file_kind = 'ORIGINAL' AND source.document_status = 'REVIEWED'
                  AND EXISTS (
                      SELECT 1 FROM hlas.dataset_sources association
                      WHERE association.dataset_version_id = version.id
                        AND association.source_file_id = source.id
                        AND association.source_role IN ('ORIGINAL', 'LEGAL_DECISION')
                  )
                """, (row, index) -> {
                    String locatorType = row.getString("locator_type");
                    String mediaType = row.getString("mime_type");
                    String originalName = row.getString("original_name");
                    boolean workbookPreviewAvailable = "EXCEL_CELL".equals(locatorType)
                            && EvidenceDocumentService.supportsWorkbookPreview(originalName, mediaType);
                    Evidence evidence = new Evidence(row.getObject("id", UUID.class),
                            row.getObject("attribute_record_id", UUID.class),
                            row.getObject("parcel_version_id", UUID.class),
                            row.getObject("dataset_version_id", UUID.class), originalName, mediaType,
                            row.getLong("size_bytes"), locatorType, parseLocator(row), row.getString("relation_type"),
                            workbookPreviewAvailable);
                    return new SavedEvidence(evidence, row.getString("storage_key"));
                }, linkId).stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    private SavedDocument mapCaseDocument(ResultSet row) throws SQLException {
        CaseDocument document = new CaseDocument(row.getObject("id", UUID.class), row.getString("original_name"),
                row.getString("mime_type"), row.getLong("size_bytes"), row.getString("document_type"),
                row.getString("provider"), row.getObject("page_count", Integer.class),
                row.getObject("created_at", OffsetDateTime.class));
        return new SavedDocument(document, row.getObject("source_file_id", UUID.class), row.getString("storage_key"));
    }

    private Region mapRegion(ResultSet row) throws SQLException {
        return new Region(row.getObject("id", UUID.class), row.getString("locator_type"), parseLocator(row));
    }

    private JsonNode parseLocator(ResultSet row) throws SQLException {
        return json.readTree(row.getString("locator"));
    }

    record SavedDocument(CaseDocument document, UUID sourceId, String storageKey) {}

    record SavedEvidence(Evidence evidence, String storageKey) {}
}
