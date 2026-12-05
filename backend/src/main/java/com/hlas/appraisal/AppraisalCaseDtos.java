package com.hlas.appraisal;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import tools.jackson.databind.JsonNode;

import com.hlas.gis.MapDtos.AxisOrder;

final class AppraisalCaseDtos {
    private AppraisalCaseDtos() {}

    enum CaseStatus { DRAFT, IN_PROGRESS }

    enum DeclarationField { LAND_USER, LAND_TYPE, DECLARED_AREA_M2 }

    record DeclarationChange(JsonNode value, UUID sourceRegionId, Boolean confirmEvidence) {}

    record Declaration(String value, UUID sourceRegionId, UUID documentId) {}

    record SaveCase(
            @Size(max = 255) String title,
            @Size(max = 10000) String notes,
            @Size(max = 30) String sheetNumber,
            @Size(max = 30) String parcelNumber,
            CaseStatus status,
            @Positive Long revision,
            UUID activeMapVersionId,
            UUID selectedParcelVersionId,
            @Valid CoordinateInput coordinates,
            Map<DeclarationField, DeclarationChange> declarations) {}

    record CoordinateInput(UUID datasetVersionId, Integer srid, AxisOrder axisOrder,
                           @Size(min = 3, max = 2000) List<List<Double>> points, UUID sourceRegionId) {}

    record SavedCoordinates(UUID id, int version, UUID datasetVersionId, int srid, AxisOrder axisOrder,
                            List<List<Double>> points, UUID sourceRegionId, JsonNode geometry) {
        CoordinateInput input() {
            return new CoordinateInput(datasetVersionId, srid, axisOrder, points, sourceRegionId);
        }
    }

    record CaseSummary(UUID id, String code, String title, String notes, String sheetNumber, String parcelNumber,
                       CaseStatus status, long revision, UUID activeMapVersionId, UUID selectedParcelVersionId,
                       Instant createdAt, Instant updatedAt) {}

    record CasePage(List<CaseSummary> items, UUID nextCursor) {}

    record CaseDetail(UUID id, String code, String title, String notes, String sheetNumber, String parcelNumber,
                      CaseStatus status, long revision, UUID activeMapVersionId, UUID selectedParcelVersionId,
                      UUID selectedParcelMapVersionId, String selectedParcelSheetNumber, String selectedParcelNumber,
                      String mapAvailability, Instant createdAt, Instant updatedAt,
                      SavedCoordinates coordinates, Map<DeclarationField, Declaration> declarations) {}
}
