package com.hlas.appraisal;

import java.math.BigDecimal;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.regex.Pattern;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.JsonNode;

import com.hlas.appraisal.AppraisalCaseDtos.CaseDetail;
import com.hlas.appraisal.AppraisalCaseDtos.CasePage;
import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.CaseSummary;
import com.hlas.appraisal.AppraisalCaseDtos.CoordinateInput;
import com.hlas.appraisal.AppraisalCaseDtos.Declaration;
import com.hlas.appraisal.AppraisalCaseDtos.DeclarationChange;
import com.hlas.appraisal.AppraisalCaseDtos.DeclarationField;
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

    private final AppraisalCaseRepository cases;
    private final MapService maps;

    AppraisalCaseService(AppraisalCaseRepository cases, MapService maps) {
        this.cases = cases;
        this.maps = maps;
    }

    CasePage list(UUID owner, String query, CaseStatus status, UUID cursor) {
        String search = query == null ? "" : query.strip().toLowerCase(Locale.ROOT);
        PagePosition position = null;
        if (cursor != null) {
            position = cases.position(owner, cursor).orElseThrow(AppraisalCaseService::notFound);
        }
        List<CaseSummary> page = cases.list(owner, search, status, position, PAGE_SIZE + 1);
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
                coordinates, cases.declarations(c.id()));
    }

    private StoredCase requireCase(UUID owner, UUID id, boolean lock) {
        return cases.find(owner, id, lock).orElseThrow(AppraisalCaseService::notFound);
    }

    private SaveCase normalize(SaveCase input) {
        String title = trimmed(input.title());
        if (title == null || input.status() == null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return new SaveCase(title, trimmed(input.notes()), trimmed(input.sheetNumber()), trimmed(input.parcelNumber()),
                input.status(), input.revision(), input.activeMapVersionId(), input.selectedParcelVersionId(),
                input.coordinates(), input.declarations());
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
