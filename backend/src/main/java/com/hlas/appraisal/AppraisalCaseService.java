package com.hlas.appraisal;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.regex.Pattern;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.hlas.ai.TemporaryAppraisalSessionService;
import com.hlas.ai.TemporaryAppraisalSessionService.PendingPdf;
import com.hlas.document.DocumentRepository;
import com.hlas.document.DocumentRepository.ArchivedPdf;

import com.hlas.appraisal.AppraisalCaseDtos.CaseDetail;
import com.hlas.appraisal.AppraisalCaseDtos.CasePage;
import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.CaseSummary;
import com.hlas.appraisal.AppraisalCaseDtos.CoordinateInput;
import com.hlas.appraisal.AppraisalCaseDtos.Declaration;
import com.hlas.appraisal.AppraisalCaseDtos.DeclarationChange;
import com.hlas.appraisal.AppraisalCaseDtos.DeclarationField;
import com.hlas.appraisal.AppraisalCaseDtos.IntakeDetails;
import com.hlas.appraisal.AppraisalCaseDtos.SaveCase;
import com.hlas.appraisal.AppraisalCaseDtos.SavedCoordinates;
import com.hlas.appraisal.AppraisalCaseRepository.DocumentSource;
import com.hlas.appraisal.AppraisalCaseRepository.PagePosition;
import com.hlas.appraisal.AppraisalCaseRepository.StoredCase;
import com.hlas.gis.MapDtos.GeometryRequest;
import com.hlas.gis.MapService;

@Service
class AppraisalCaseService {
    private static final int PAGE_SIZE = 30;
    private static final int MAX_DECLARATION_LENGTH = 255;
    private static final Pattern DECIMAL = Pattern.compile("[0-9]+(?:\\.[0-9]+)?");
    private static final Pattern COORDINATE = Pattern.compile("[+-]?(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)");

    private final AppraisalCaseRepository cases;
    private final MapService maps;

    AppraisalCaseService(AppraisalCaseRepository cases, MapService maps) {
        this.cases = cases;
        this.maps = maps;
    }

    CasePage list(UUID owner, String query, CaseStatus status, Instant updatedFrom, Instant updatedBefore, UUID cursor) {
        if (updatedFrom != null && updatedBefore != null && !updatedFrom.isBefore(updatedBefore)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Khoảng thời gian không hợp lệ.");
        }
        String search = query == null ? "" : query.strip().toLowerCase(Locale.ROOT);
        PagePosition position = null;
        if (cursor != null) {
            position = cases.position(owner, cursor).orElseThrow(AppraisalCaseService::notFound);
        }
        List<CaseSummary> page = cases.list(owner, search, status, updatedFrom, updatedBefore, position, PAGE_SIZE + 1);
        if (page.size() <= PAGE_SIZE) {
            return new CasePage(page, null);
        }
        return new CasePage(page.subList(0, PAGE_SIZE), page.get(PAGE_SIZE - 1).id());
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public CaseDetail get(UUID owner, UUID id) {
        return detail(requireCase(owner, id, false));
    }

    @Transactional
    public CaseDetail create(UUID owner, SaveCase input) {
        SaveCase normalized = normalize(input);
        if (normalized.revision() != null || normalized.coordinates() != null
                && normalized.coordinates().sourceRegionId() != null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        requireNewReferences(normalized, null, null);
        UUID id = cases.insert(owner, normalized);
        if (normalized.coordinates() != null) {
            cases.attachFirstInput(owner, id, saveCoordinates(owner, id, normalized.coordinates()));
        }
        saveDeclarations(id, normalized.declarations());
        cases.event(id, owner, "CASE_CREATED", 1);
        return get(owner, id);
    }

    @Transactional
    public CaseDetail update(UUID owner, UUID id, SaveCase input) {
        SaveCase normalized = normalize(input);
        if (normalized.revision() == null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }

        // Tuần tự hóa lưu đầu vào, sửa hồ sơ và gắn tài liệu của cùng một hồ sơ.
        StoredCase previous = requireCase(owner, id, true);
        if (previous.summary().revision() != normalized.revision()) {
            throw conflict();
        }
        requireNewReferences(normalized, previous.summary().activeMapVersionId(), previous.summary().selectedParcelVersionId());

        UUID inputId = updateInput(owner, id, previous.inputId(), normalized.coordinates());
        if (!cases.update(owner, id, normalized, inputId)) {
            throw conflict();
        }
        saveDeclarations(id, normalized.declarations());
        cases.event(id, owner, "CASE_UPDATED", normalized.revision() + 1);
        return get(owner, id);
    }

    @Transactional
    public void archive(UUID owner, UUID id, long revision) {
        StoredCase previous = requireCase(owner, id, true);
        if (previous.summary().revision() != revision || !cases.archive(owner, id, revision)) {
            throw conflict();
        }
        cases.event(id, owner, "CASE_ARCHIVED", revision + 1);
    }

    private void saveDeclarations(UUID caseId, Map<DeclarationField, DeclarationChange> changes) {
        if (changes == null || changes.isEmpty()) {
            return;
        }
        Map<DeclarationField, Declaration> previous = cases.declarations(caseId);
        for (var entry : changes.entrySet()) {
            DeclarationField field = entry.getKey();
            DeclarationChange change = entry.getValue();
            if (change == null) {
                cases.deleteDeclaration(caseId, field);
                continue;
            }
            Declaration current = previous.get(field);
            DeclaredValue value = declarationValue(field, change.value());
            UUID regionId = change.sourceRegionId();
            boolean confirmed = Boolean.TRUE.equals(change.confirmEvidence());
            boolean valueChanged = current != null && !value.matches(current);
            UUID oldRegionId = current == null ? null : current.sourceRegionId();

            // Xác nhận lại nguồn khi đổi giá trị đã có chứng cứ hoặc gắn nguồn mới.
            boolean reconfirm = valueChanged && oldRegionId != null;
            boolean newSource = regionId != null && !Objects.equals(regionId, oldRegionId);
            if (((reconfirm || newSource) && (regionId == null || !confirmed)) || (confirmed && regionId == null)) {
                throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT,
                        "Cần chọn và xác nhận vùng chứng cứ cho khai báo.");
            }
            DocumentSource source = null;
            if (regionId != null) {
                source = cases.source(caseId, regionId).orElseThrow(AppraisalCaseService::notFound);
            }
            cases.saveDeclaration(caseId, field, value.text(), value.area(), regionId, source);
        }
    }

    private DeclaredValue declarationValue(DeclarationField field, JsonNode node) {
        if (node == null || !node.isTextual()) {
            throw invalidDeclaration();
        }
        String value = node.asText().strip();
        if (value.isEmpty() || value.length() > MAX_DECLARATION_LENGTH || value.indexOf(0) >= 0) {
            throw invalidDeclaration();
        }
        if (field != DeclarationField.DECLARED_AREA_M2) {
            return new DeclaredValue(value, null);
        }
        if (!DECIMAL.matcher(value).matches()) {
            throw invalidDeclaration();
        }
        BigDecimal area = new BigDecimal(value);
        if (area.signum() <= 0) {
            throw invalidDeclaration();
        }
        return new DeclaredValue(null, area);
    }

    private UUID updateInput(UUID owner, UUID id, UUID previousInputId, CoordinateInput input) {
        if (input == null) {
            return null;
        }
        if (previousInputId != null && cases.readInput(id, previousInputId).input().equals(input)) {
            return previousInputId;
        }
        return saveCoordinates(owner, id, input);
    }

    private UUID saveCoordinates(UUID owner, UUID caseId, CoordinateInput input) {
        if (input.datasetVersionId() == null || !cases.lockPublishedMap(input.datasetVersionId())) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT);
        }
        var validation = maps.validateGeometry(new GeometryRequest(input.datasetVersionId(), input.srid(),
                input.axisOrder(), input.points()));
        if (!validation.valid()) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT);
        }
        DocumentSource source = null;
        if (input.sourceRegionId() != null) {
            source = cases.source(caseId, input.sourceRegionId()).orElseThrow(AppraisalCaseService::notFound);
        }
        return cases.appendInput(caseId, owner, input, validation.sourceEwkt(), validation.geometry().toString(), source);
    }

    private void requireNewReferences(SaveCase input, UUID previousMapId, UUID previousParcelId) {
        UUID newMapId = input.activeMapVersionId();
        if (newMapId != null && !Objects.equals(newMapId, previousMapId)
                && (!cases.lockPublishedMap(newMapId) || !maps.hasPublishedVersion(newMapId))) {
            throw notFound();
        }
        UUID newParcelId = input.selectedParcelVersionId();
        if (newParcelId != null && !Objects.equals(newParcelId, previousParcelId)
                && cases.lockPublishedParcelVersion(newParcelId).filter(maps::hasPublishedVersion).isEmpty()) {
            throw notFound();
        }
    }

    private CaseDetail detail(StoredCase stored) {
        CaseSummary c = stored.summary();
        SavedCoordinates coordinates = null;
        if (stored.inputId() != null) {
            coordinates = cases.readInput(c.id(), stored.inputId());
        }
        String availability = stored.mapStatus();
        if (c.activeMapVersionId() != null && !"PUBLISHED".equals(availability) && !"ARCHIVED".equals(availability)) {
            availability = "UNAVAILABLE";
        }
        return new CaseDetail(c.id(), c.code(), c.title(), c.notes(), c.sheetNumber(), c.parcelNumber(), c.status(),
                c.revision(), c.activeMapVersionId(), c.selectedParcelVersionId(), stored.parcelMapVersionId(),
                stored.selectedSheet(), stored.selectedNumber(), availability, c.createdAt(), c.updatedAt(),
                coordinates, cases.declarations(c.id()), stored.intake(), c.resumeStep(), stored.coordinateDraft(),
                c.resumeStep() == null || c.resumeStep() == AppraisalCaseDtos.ResumeStep.WORKSPACE
                        ? List.of() : cases.reviewDocuments(c.id()));
    }

    private StoredCase requireCase(UUID owner, UUID id, boolean lock) {
        return cases.find(owner, id, lock).orElseThrow(AppraisalCaseService::notFound);
    }

    private SaveCase normalize(SaveCase input) {
        String title = trimmed(input.title());
        IntakeDetails intake = input.intake();
        if (intake != null && (intake.pendingReview() == null && trimmed(intake.applicantName()) == null
                || intake.pendingReview() != null && input.resumeStep() != AppraisalCaseDtos.ResumeStep.FIELD_REVIEW)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (title == null || input.status() == null
                || input.coordinateDraft() != null && (input.resumeStep() == null
                    || input.resumeStep() == AppraisalCaseDtos.ResumeStep.WORKSPACE)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (input.resumeStep() == AppraisalCaseDtos.ResumeStep.COORDINATE_REVIEW
                && input.status() == CaseStatus.IN_PROGRESS && input.coordinateDraft() != null) {
            if (input.coordinates() != null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            validateReviewedPoints(input.coordinateDraft());
        }
        return new SaveCase(title, trimmed(input.notes()), trimmed(input.sheetNumber()), trimmed(input.parcelNumber()),
                input.status(), input.revision(), input.activeMapVersionId(), input.selectedParcelVersionId(),
                input.coordinates(), input.declarations(), input.intake(), input.resumeStep(), input.coordinateDraft());
    }

    // These are ordered input pairs, not a georeferenced polygon.
    private static void validateReviewedPoints(String text) {
        String[] rows = text.split("\n", -1);
        if (rows.length < 3 || rows.length > 2000) throw invalidPoints();
        var seen = new HashSet<List<BigDecimal>>();
        for (String row : rows) {
            String[] pair = row.split(" ", -1);
            if (pair.length != 2 || !seen.add(List.of(ordinate(pair[0]), ordinate(pair[1])))) throw invalidPoints();
        }
    }

    private static BigDecimal ordinate(String value) {
        if (value.length() > 26 || !COORDINATE.matcher(value).matches()) throw invalidPoints();
        return new BigDecimal(value).stripTrailingZeros();
    }

    private static ResponseStatusException invalidPoints() {
        return new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Bảng tọa độ không hợp lệ.");
    }

    private String trimmed(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }
        return value.strip();
    }

    private static ResponseStatusException notFound() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    private static ResponseStatusException invalidDeclaration() {
        return new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Giá trị khai báo không hợp lệ.");
    }

    private record DeclaredValue(String text, BigDecimal area) {
        boolean matches(Declaration declaration) {
            if (area != null) {
                return area.compareTo(new BigDecimal(declaration.value())) == 0;
            }
            return text.equals(declaration.value());
        }
    }

    private static ResponseStatusException conflict() {
        return new ResponseStatusException(HttpStatus.CONFLICT);
    }
}

@Service
class WorkingCasePersistence {
    private static final int MAX_LAND_ORIGIN_LENGTH = 3000;
    private final AppraisalCaseService cases;
    private final DocumentRepository documents;
    private final TemporaryAppraisalSessionService sessions;
    private final JdbcClient jdbc;
    private final ObjectMapper json;
    private final TransactionTemplate transaction;

    WorkingCasePersistence(AppraisalCaseService cases, DocumentRepository documents,
                           TemporaryAppraisalSessionService sessions, JdbcClient jdbc, ObjectMapper json,
                           PlatformTransactionManager transactionManager) {
        this.cases = cases;
        this.documents = documents;
        this.sessions = sessions;
        this.jdbc = jdbc;
        this.json = json;
        this.transaction = new TransactionTemplate(transactionManager);
    }

    CaseDetail save(UUID owner, UUID sessionId, Commit request) {
        return sessions.promote(owner, sessionId, request.caseId(), request.sessionRevision(), pending ->
                transaction.execute(status -> commit(owner, request, pending)));
    }

    private CaseDetail commit(UUID owner, Commit request, List<PendingPdf> pending) {
        SaveCase input = request.form();
        CaseDetail previous;
        if (request.caseId() == null) {
            if (input.revision() != null || request.reviews().stream().anyMatch(review -> review.sourceRevision() != null)) throw invalid();
            previous = cases.create(owner, new SaveCase(input.title(), input.notes(), input.sheetNumber(),
                    input.parcelNumber(), input.status(), null, input.activeMapVersionId(),
                    input.selectedParcelVersionId(), null, null, input.intake(), input.resumeStep(), input.coordinateDraft()));
        } else {
            if (input.revision() == null) throw invalid();
            documents.lockForPdfImport(request.caseId(), owner, input.revision());
            previous = cases.get(owner, request.caseId());
        }
        UUID caseId = previous.id();
        Map<UUID, Uploaded> uploaded = new java.util.LinkedHashMap<>();
        for (PendingPdf pdf : pending) {
            ArchivedPdf archived = documents.archivePdf(caseId, owner, pdf);
            uploaded.put(pdf.id(), new Uploaded(archived, json.valueToTree(pdf.batches())));
        }

        if (input.intake() != null && input.intake().pendingReview() != null && !request.reviews().isEmpty()) {
            throw invalid();
        }
        Map<String, List<ResolvedReview>> reviews = new java.util.LinkedHashMap<>();
        Map<ArchivedSource, Uploaded> sources = new java.util.HashMap<>();
        for (ReviewInput decision : request.reviews()) {
            Uploaded source = decision.sourceRevision() == null
                    ? uploaded.get(decision.documentId()) : sources.computeIfAbsent(
                            new ArchivedSource(decision.documentId(), decision.sourceRevision()),
                            key -> archivedReviewSource(previous, decision));
            ResolvedReview resolved = resolve(owner, decision, source, input);
            String key = reviewField(decision);
            var field = reviews.computeIfAbsent(key, ignored -> new java.util.ArrayList<>());
            if (!key.startsWith("PARCELS_") && !"SHARED_USER".equals(key) && !field.isEmpty()
                    && !field.getFirst().decision().value().strip().equals(decision.value().strip())) throw invalid();
            if (field.stream().noneMatch(item -> item.region().equals(resolved.region()))) field.add(resolved);
        }
        SaveCase finalized = applyReviews(input, previous.revision(), reviews);
        CaseDetail updated = cases.update(owner, caseId, finalized);
        persistHistory(owner, previous, updated, uploaded, reviews);
        return updated.resumeStep() == null || updated.resumeStep() == AppraisalCaseDtos.ResumeStep.WORKSPACE
                ? updated : cases.get(owner, caseId);
    }

    private Uploaded archivedReviewSource(CaseDetail ownerCase, ReviewInput decision) {
        if (decision.sourceRevision() > ownerCase.revision()) throw invalid();
        return jdbc.sql("""
                SELECT run.source_file_id, run.original_batches
                FROM hlas.case_document_ocr_runs run
                JOIN hlas.source_files source ON source.id = run.source_file_id
                WHERE run.case_id = :caseId AND run.document_id = :documentId AND run.case_revision = :revision
                  AND source.document_status <> 'REVOKED'
                """).param("caseId", ownerCase.id()).param("documentId", decision.documentId())
                .param("revision", decision.sourceRevision())
                .query((row, index) -> new Uploaded(new ArchivedPdf(decision.documentId(),
                        row.getObject("source_file_id", UUID.class)), json.readTree(row.getString("original_batches"))))
                .optional().orElseThrow(WorkingCasePersistence::invalid);
    }

    private ResolvedReview resolve(UUID owner, ReviewInput decision, Uploaded item, SaveCase input) {
        int maxLength = "LAND_ORIGIN".equals(decision.field()) ? MAX_LAND_ORIGIN_LENGTH : 255;
        if (!"COORDINATES".equals(decision.field()) && decision.value().length() > maxLength) throw invalid();
        if (item == null) throw invalid();
        JsonNode batch = item.batches().path(decision.batch());
        JsonNode candidate = null;
        if ("COORDINATES".equals(decision.field())) {
            candidate = batch.path("coordinateTables").path(decision.item());
        } else {
            for (JsonNode finding : batch.path("fields")) {
                if (decision.field().equals(finding.path("field").asText())) {
                    candidate = finding.path("candidates").path(decision.item());
                    break;
                }
            }
        }
        if (candidate == null || !candidate.isObject()) throw invalid();
        if (input.intake() != null && input.resumeStep() != null && !"COORDINATES".equals(decision.field())
                && !matchesIntakeSource(decision, candidate)) throw invalid();
        if ("COORDINATES".equals(decision.field()) && input.coordinateDraft() != null
                && !decision.value().startsWith("CAD_NATIVE:")) {
            requireReviewedTable(input, candidate);
        }
        JsonNode evidence = candidate.path("evidence");
        JsonNode locator = evidence.path("locator");
        if (!"PDF_REGION".equals(evidence.path("locatorType").asText())
                || !locator.path("page").isIntegralNumber()
                || locator.path("page").asInt() != candidate.path("page").asInt()
                || locator.path("page").asInt() < 1
                || locator.path("page").asInt() > batch.path("pageCount").asInt()) throw invalid();
        UUID region = documents.archivePdfRegion(item.archived(), owner, locator, evidence.path("method").asText());
        String original = "COORDINATES".equals(decision.field())
                ? candidate.path("points").toString() : candidate.path("originalValue").asText();
        return new ResolvedReview(decision, item.archived(), region, original);
    }

    private static void requireReviewedTable(SaveCase input, JsonNode table) {
        if (input.status() != CaseStatus.IN_PROGRESS || input.coordinates() != null
                || input.resumeStep() != AppraisalCaseDtos.ResumeStep.COORDINATE_REVIEW) throw invalid();
        String[] rows = input.coordinateDraft().split("\n", -1);
        JsonNode points = table.path("points");
        if (!points.isArray() || points.size() != rows.length
                || table.path("expectedPointCount").isNumber() && table.path("expectedPointCount").asInt() != rows.length
                || !table.path("rows").isEmpty() && table.path("rows").size() != rows.length) throw invalid();
        for (int index = 0; index < rows.length; index++) {
            JsonNode point = points.path(index);
            String pair = point.path(0).asText() + " " + point.path(1).asText();
            if (!rows[index].equals(pair.replace(',', '.'))) throw invalid();
        }
    }

    private static boolean matchesIntakeSource(ReviewInput decision, JsonNode candidate) {
        String original = candidate.path("originalValue").asText("");
        String normalized = candidate.path("normalizedValue").asText("");
        String value = decision.value().strip();
        switch (decision.field()) {
            case "APPLICANT_ADDRESS", "PARCEL_ADDRESS" -> {
                return addressKey(value).equals(addressKey(original)) || addressKey(value).equals(addressKey(normalized));
            }
            case "DECLARED_AREA_M2", "BUILDING_AREA_M2" -> {
                if (!normalized.matches("\\d{1,12}(?:[.,]\\d{1,4})?") || !value.matches("\\d{1,12}(?:[.,]\\d{1,4})?")) return false;
                return new java.math.BigDecimal(normalized.replace(',', '.'))
                        .compareTo(new java.math.BigDecimal(value.replace(',', '.'))) == 0;
            }
            default -> {
                return value.equals(original.strip()) || value.equals(normalized.strip())
                        || intakeTextKey(value).equals(intakeTextKey(original))
                        || intakeTextKey(value).equals(intakeTextKey(normalized));
            }
        }
    }

    private static String intakeTextKey(String value) {
        return java.text.Normalizer.normalize(value.strip(), java.text.Normalizer.Form.NFC)
                .toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ");
    }

    private static String addressKey(String value) {
        return intakeTextKey(value).replaceAll("[^\\p{L}\\p{M}\\p{N}]+", " ").strip()
                .replaceAll("\\btp (?=\\S)", "thành phố ");
    }

    private SaveCase applyReviews(SaveCase input, long revision, Map<String, List<ResolvedReview>> reviews) {
        var declarations = new java.util.EnumMap<DeclarationField, DeclarationChange>(DeclarationField.class);
        if (input.declarations() != null) declarations.putAll(input.declarations());
        String sheet = input.sheetNumber();
        String parcel = input.parcelNumber();
        CoordinateInput coordinates = input.coordinates();
        for (var entry : reviews.entrySet()) {
            var review = entry.getValue().getFirst();
            String value = review.decision().value().strip();
            switch (entry.getKey()) {
                case "SHEET_NUMBER" -> sheet = identifier(value);
                case "PARCEL_NUMBER" -> parcel = identifier(value);
                case "COORDINATES" -> {
                    if (value.startsWith("CAD_NATIVE:")) {
                        validateNativeReview(value);
                        break;
                    }
                    if (coordinates == null && input.coordinateDraft() != null) break;
                    if (coordinates == null) throw invalid();
                    coordinates = new CoordinateInput(coordinates.datasetVersionId(), coordinates.srid(),
                            coordinates.axisOrder(), coordinates.points(), review.region());
                }
                case "LAND_USER", "LAND_TYPE", "DECLARED_AREA_M2" -> declarations.put(
                        DeclarationField.valueOf(entry.getKey()),
                        new DeclarationChange(json.valueToTree(value), review.region(), true));
                default -> {
                    for (ResolvedReview item : entry.getValue()) {
                        requireIntakeValue(input.intake(), item.decision());
                    }
                }
            }
        }
        return new SaveCase(input.title(), input.notes(), sheet, parcel, input.status(), revision,
                input.activeMapVersionId(), input.selectedParcelVersionId(), coordinates, declarations, input.intake(), input.resumeStep(), input.coordinateDraft());
    }

    private void persistHistory(UUID owner, CaseDetail before, CaseDetail after, Map<UUID, Uploaded> uploaded,
                                Map<String, List<ResolvedReview>> reviews) {
        for (Uploaded item : uploaded.values()) {
            if (item.batches().isEmpty()) continue;
            jdbc.sql("""
                    INSERT INTO hlas.case_document_ocr_runs
                        (document_id, case_id, source_file_id, case_revision, original_batches)
                    VALUES (:document, :caseId, :source, :revision, CAST(:batches AS jsonb))
                    """).param("document", item.archived().documentId()).param("caseId", after.id())
                    .param("source", item.archived().sourceId()).param("revision", after.revision())
                    .param("batches", item.batches().toString()).update();
        }
        for (var entry : reviews.entrySet()) {
            String field = entry.getKey();
            String decisionValue = entry.getValue().getFirst().decision().value().strip();
            String confirmedValue = "COORDINATES".equals(field) && decisionValue.startsWith("CAD_NATIVE:")
                    ? decisionValue : value(after, field);
            jdbc.sql("""
                    INSERT INTO hlas.case_extraction_reviews
                        (case_id, case_revision, field_key, previous_value, confirmed_value, confirmed_by)
                    VALUES (:caseId, :revision, :field, :previous, :confirmed, :owner)
                    """).param("caseId", after.id()).param("revision", after.revision()).param("field", field)
                    .param("previous", value(before, field)).param("confirmed", confirmedValue)
                    .param("owner", owner).update();
            for (ResolvedReview review : entry.getValue()) {
                jdbc.sql("""
                        INSERT INTO hlas.case_extraction_review_evidence
                            (case_id, case_revision, field_key, document_id, source_file_id, source_region_id, original_value)
                        VALUES (:caseId, :revision, :field, :document, :source, :region, :original)
                        """).param("caseId", after.id()).param("revision", after.revision()).param("field", field)
                        .param("document", review.archived().documentId()).param("source", review.archived().sourceId())
                        .param("region", review.region()).param("original", review.original()).update();
            }
            keepPreviousEvidence(before, after, field);
        }
    }

    private void keepPreviousEvidence(CaseDetail before, CaseDetail after, String field) {
        UUID region = switch (field) {
            case "COORDINATES" -> before.coordinates() == null ? null : before.coordinates().sourceRegionId();
            case "LAND_USER", "LAND_TYPE", "DECLARED_AREA_M2" -> {
                Declaration fieldValue = before.declarations().get(DeclarationField.valueOf(field));
                yield fieldValue == null ? null : fieldValue.sourceRegionId();
            }
            default -> null;
        };
        if (region == null) return;
        jdbc.sql("""
                INSERT INTO hlas.case_extraction_review_evidence
                    (case_id, case_revision, field_key, document_id, source_file_id, source_region_id, original_value)
                SELECT document.case_id, :revision, :field, document.id, document.source_file_id, region.id,
                       jsonb_build_object('relation', 'PREVIOUS', 'value', CAST(:original AS text))::text
                FROM hlas.case_documents document
                JOIN hlas.source_regions region ON region.source_file_id = document.source_file_id
                WHERE document.case_id = :caseId AND region.id = :region
                ON CONFLICT DO NOTHING
                """).param("revision", after.revision()).param("field", field).param("caseId", after.id())
                .param("region", region).param("original", value(before, field)).update();
    }

    private String value(CaseDetail detail, String field) {
        return switch (field) {
            case "SHEET_NUMBER" -> detail.sheetNumber();
            case "PARCEL_NUMBER" -> detail.parcelNumber();
            case "COORDINATES" -> detail.coordinates() == null ? detail.coordinateDraft() : json.writeValueAsString(detail.coordinates().input());
            case "LAND_USER", "LAND_TYPE", "DECLARED_AREA_M2" -> {
                Declaration declaration = detail.declarations().get(DeclarationField.valueOf(field));
                yield declaration == null ? null : declaration.value();
            }
            default -> intakeValue(detail.intake(), field);
        };
    }

    private static String reviewField(ReviewInput review) {
        if (review.intakeYear() == null && review.intakeRow() == null) return review.field();
        if (review.intakeYear() == null || review.intakeRow() == null
                || review.intakeYear() != 1997 && review.intakeYear() != 2014
                || !"SHEET_NUMBER".equals(review.field()) && !"PARCEL_NUMBER".equals(review.field())) throw invalid();
        return "PARCELS_" + review.intakeYear();
    }

    private void requireIntakeValue(IntakeDetails intake, ReviewInput review) {
        if (intake == null) throw invalid();
        String value = review.value().strip();
        String field = reviewField(review);
        if ("PARCELS_1997".equals(field) || "PARCELS_2014".equals(field)) {
            var parcels = review.intakeYear() == 1997 ? intake.parcels1997() : intake.parcels2014();
            int row = review.intakeRow();
            if (parcels == null || row >= parcels.size()) throw invalid();
            var parcel = parcels.get(row);
            String confirmed = "SHEET_NUMBER".equals(review.field()) ? parcel.sheetNumber() : parcel.parcelNumber();
            if (!value.equals(confirmed)) throw invalid();
        } else if ("SHARED_USER".equals(field)) {
            if (intake.sharedUsers() == null || !intake.sharedUsers().contains(value)) throw invalid();
        } else if ("BUILDING_AREA_M2".equals(field)) {
            if (intake.buildingAreaM2() == null || !value.matches("[0-9]{1,12}([.][0-9]{1,4})?")
                    || intake.buildingAreaM2().compareTo(new BigDecimal(value)) != 0) throw invalid();
        } else if (!value.equals(intakeValue(intake, field))) {
            throw invalid();
        }
    }

    private String intakeValue(IntakeDetails intake, String field) {
        if (intake == null) return null;
        return switch (field) {
            case "APPLICANT_NAME" -> intake.applicantName();
            case "APPLICANT_ADDRESS" -> intake.applicantAddress();
            case "SHARED_USER" -> intake.sharedUsers() == null ? null : String.join("\n", intake.sharedUsers());
            case "PARCELS_1997" -> intake.parcels1997() == null ? null : json.writeValueAsString(intake.parcels1997());
            case "PARCELS_2014" -> intake.parcels2014() == null ? null : json.writeValueAsString(intake.parcels2014());
            case "PARCEL_ADDRESS" -> intake.parcelAddress();
            case "LAND_ORIGIN" -> intake.landOrigin();
            case "FIRST_USE" -> intake.firstUse();
            case "LAND_HISTORY" -> intake.landHistory();
            case "DWELLING" -> intake.dwelling();
            case "STRUCTURES" -> intake.structures();
            case "BUILDING_AREA_M2" -> intake.buildingAreaM2() == null ? null : intake.buildingAreaM2().toPlainString();
            case "FLOORS" -> Objects.toString(intake.floors(), null);
            case "PROPERTY_DETAILS" -> intake.propertyDetails();
            default -> null;
        };
    }

    List<ReviewEvidence> history(UUID owner, UUID caseId) {
        documents.requireCase(caseId, owner);
        return jdbc.sql("""
                SELECT review.case_revision, review.field_key, review.previous_value, review.confirmed_value,
                       source.original_name, link.document_id, link.source_region_id, region.locator,
                       CASE WHEN pg_input_is_valid(link.original_value, 'jsonb')
                           THEN coalesce(link.original_value::jsonb ->> 'relation' = 'PREVIOUS', false)
                           ELSE false END AS previous_evidence
                FROM hlas.case_extraction_reviews review
                JOIN hlas.case_extraction_review_evidence link USING (case_id, case_revision, field_key)
                JOIN hlas.source_files source ON source.id = link.source_file_id
                JOIN hlas.source_regions region ON region.id = link.source_region_id
                WHERE review.case_id = :caseId AND source.document_status <> 'REVOKED'
                ORDER BY review.case_revision DESC, review.field_key, link.source_region_id
                """).param("caseId", caseId)
                .query((row, index) -> new ReviewEvidence(row.getLong("case_revision"), row.getString("field_key"),
                        row.getString("previous_value"), row.getString("confirmed_value"), row.getString("original_name"),
                        row.getObject("document_id", UUID.class), row.getObject("source_region_id", UUID.class),
                        json.readTree(row.getString("locator")), row.getBoolean("previous_evidence"))).list();
    }

    private void validateNativeReview(String value) {
        JsonNode data;
        try {
            data = json.readTree(value.substring("CAD_NATIVE:".length()));
        } catch (tools.jackson.core.JacksonException error) {
            throw invalid();
        }
        if (data == null || !data.isObject() || !data.path("source").asText().matches("[a-f0-9]{64}")) throw invalid();
        JsonNode points = data.path("points");
        if (!points.isArray() || points.size() < 4 || points.size() > 501
                || !points.path(0).equals(points.path(points.size() - 1))) throw invalid();
        var ordinates = new java.util.ArrayList<String>();
        for (JsonNode point : points) {
            if (!point.isArray() || point.size() != 2 || !point.path(0).isNumber() || !point.path(1).isNumber()) throw invalid();
            double east = point.path(0).asDouble();
            double north = point.path(1).asDouble();
            if (!Double.isFinite(east) || !Double.isFinite(north) || Math.abs(east) > 1e9 || Math.abs(north) > 1e9) {
                throw invalid();
            }
            ordinates.add(east + " " + north);
        }
        // Lưu ranh khảo sát cùng chứng cứ OCR mà không ghi thành đầu vào có CRS xác minh.
        boolean valid = jdbc.sql("""
                SELECT public.ST_IsValid(geometry) AND public.ST_Area(geometry) > 0
                FROM (SELECT public.ST_GeomFromText(:wkt) AS geometry) parcel
                """).param("wkt", "POLYGON((" + String.join(",", ordinates) + "))").query(Boolean.class).single();
        if (!valid) throw invalid();
    }

    private static String identifier(String value) {
        if (value.length() > 30 || value.isBlank()) throw invalid();
        return value;
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Đề xuất hoặc chứng cứ không còn hợp lệ.");
    }

    record Commit(UUID caseId, @Positive long sessionRevision, @NotNull @Valid SaveCase form,
                  @NotNull @Size(max = 100) List<@NotNull @Valid ReviewInput> reviews) {}

    record ReviewInput(@NotNull UUID documentId, @PositiveOrZero int batch, @PositiveOrZero int item,
                       @NotBlank @Size(max = 30) String field, @NotBlank @Size(max = 32768) String value,
                       Integer intakeYear, @PositiveOrZero Integer intakeRow, @Positive Long sourceRevision) {}

    record ReviewEvidence(long revision, String field, String previousValue, String confirmedValue,
                          String filename, UUID documentId, UUID regionId, JsonNode locator, boolean previousEvidence) {}

    private record ArchivedSource(UUID documentId, long revision) {}
    private record Uploaded(ArchivedPdf archived, JsonNode batches) {}
    private record ResolvedReview(ReviewInput decision, ArchivedPdf archived, UUID region, String original) {}
}
