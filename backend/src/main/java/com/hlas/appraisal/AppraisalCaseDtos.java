package com.hlas.appraisal;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Digits;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;
import tools.jackson.databind.JsonNode;

import com.hlas.gis.MapDtos.AxisOrder;

final class AppraisalCaseDtos {
    private AppraisalCaseDtos() {}

    enum CaseStatus { DRAFT, IN_PROGRESS }

    enum ResumeStep { FIELD_REVIEW, COORDINATE_REVIEW, WORKSPACE }

    enum DeclarationField { LAND_USER, LAND_TYPE, DECLARED_AREA_M2 }

    record DeclarationChange(JsonNode value, UUID sourceRegionId, Boolean confirmEvidence) {}

    record Declaration(String value, UUID sourceRegionId, UUID documentId) {}

    record ParcelReference(@NotBlank @Size(max = 30) String sheetNumber,
                           @NotBlank @Size(max = 30) String parcelNumber) {}

    record LandTypeArea(@NotBlank @Size(max = 255) String landType,
                        @Pattern(regexp = "(?=.*[1-9])[0-9]{1,12}(?:\\.[0-9]{1,4})?") String areaM2) {}

    record IntakeDetails(
            @Size(max = 255) String applicantName,
            @Size(max = 500) String applicantAddress,
            @Size(max = 40) List<@NotBlank @Size(max = 255) String> sharedUsers,
            @Size(max = 50) List<@NotNull @Valid ParcelReference> parcels1997,
            @Size(max = 50) List<@NotNull @Valid ParcelReference> parcels2014,
            @Size(max = 500) String parcelAddress,
            @Size(max = 3000) String landOrigin,
            @Size(max = 120) String firstUse,
            @Size(max = 3000) String landHistory,
            @Size(max = 1000) String dwelling,
            @Size(max = 1000) String structures,
            @Positive @Digits(integer = 12, fraction = 4) BigDecimal buildingAreaM2,
            @Positive Integer floors,
            @Size(max = 2000) String propertyDetails,
            @Size(max = 50) List<@NotNull @Valid LandTypeArea> landTypes,
            @Valid PendingReview pendingReview) {}

    record PendingReview(
            @NotNull @Size(max = 255) String title,
            @NotNull @Size(max = 255) String applicantName,
            @NotNull @Size(max = 500) String applicantAddress,
            @NotNull @Size(max = 10240) String sharedUsers,
            @NotNull @Size(max = 50) List<@NotNull @Valid DraftParcelReference> parcels1997,
            @NotNull @Size(max = 50) List<@NotNull @Valid DraftParcelReference> parcels2014,
            @NotNull @Size(max = 500) String parcelAddress,
            @NotNull @Size(max = 18) String declaredArea,
            @NotNull @Size(max = 255) String landType,
            @NotNull @Size(max = 255) String landUser,
            @NotNull @Size(max = 3000) String landOrigin,
            @NotNull @Size(max = 120) String firstUse,
            @NotNull @Size(max = 3000) String landHistory,
            @NotNull @Size(max = 1000) String dwelling,
            @NotNull @Size(max = 1000) String structures,
            @NotNull @Size(max = 18) String buildingArea,
            @NotNull @Size(max = 4) String floors,
            @NotNull @Size(max = 2000) String propertyDetails,
            @NotNull @Size(max = 10000) String notes) {}

    record DraftParcelReference(@NotNull @Size(max = 30) String sheetNumber,
                                @NotNull @Size(max = 30) String parcelNumber) {}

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
            Map<DeclarationField, DeclarationChange> declarations,
            @Valid IntakeDetails intake, ResumeStep resumeStep, @Size(max = 96000) String coordinateDraft) {}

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
                       Instant createdAt, Instant updatedAt, String applicantName, ResumeStep resumeStep) {}

    record CasePage(List<CaseSummary> items, UUID nextCursor) {}

    record CaseDetail(UUID id, String code, String title, String notes, String sheetNumber, String parcelNumber,
                      CaseStatus status, long revision, UUID activeMapVersionId, UUID selectedParcelVersionId,
                      UUID selectedParcelMapVersionId, String selectedParcelSheetNumber, String selectedParcelNumber,
                      String mapAvailability, Instant createdAt, Instant updatedAt,
                      SavedCoordinates coordinates, Map<DeclarationField, Declaration> declarations,
                      IntakeDetails intake, ResumeStep resumeStep, String coordinateDraft,
                      List<ReviewDocument> reviewDocuments) {}

    record ReviewDocument(UUID id, String name, int pageCount, int completedPages,
                          long sourceRevision, JsonNode batches) {}
}
