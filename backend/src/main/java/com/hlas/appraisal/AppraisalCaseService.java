package com.hlas.appraisal;

import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.appraisal.AppraisalCaseDtos.CaseDetail;
import com.hlas.appraisal.AppraisalCaseDtos.CasePage;
import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.CaseSummary;
import com.hlas.appraisal.AppraisalCaseDtos.CoordinateInput;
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

    CaseDetail get(UUID owner, UUID id) {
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
        cases.event(id, owner, "CASE_UPDATED", normalized.revision() + 1);
        return get(owner, id);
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
                stored.selectedSheet(), stored.selectedNumber(), availability, c.createdAt(), c.updatedAt(), coordinates);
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
                input.coordinates());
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

    private static ResponseStatusException conflict() {
        return new ResponseStatusException(HttpStatus.CONFLICT);
    }
}
