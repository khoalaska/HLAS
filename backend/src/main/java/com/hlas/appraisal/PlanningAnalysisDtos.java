package com.hlas.appraisal;

import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.hlas.appraisal.AppraisalCaseDtos.CoordinateInput;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import tools.jackson.databind.JsonNode;

final class PlanningAnalysisDtos {
    private PlanningAnalysisDtos() {}

    enum Group { GENERAL_PLANNING, ZONING_PLANNING, LAND_USE_PLANNING }
    enum Status { INSUFFICIENT_DATA, ANALYZED }

    record Request(@NotNull @Positive Long revision, UUID inputId,
                   @NotNull Map<@NotNull Group, UUID> versions) {}

    record WorkingRequest(@Positive long sessionRevision, @NotNull @Valid CoordinateInput coordinates,
                          @NotNull Map<@NotNull Group, UUID> versions) {}

    record Result(UUID caseId, long revision, UUID inputId, Map<Group, GroupResult> planningResults,
                  List<Warning> warnings, List<MapPosition> mapPositions) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    record GroupResult(Status status, List<Item> items) {}

    record Item(String id, String landUseCode, BigDecimal intersectionAreaM2,
                BigDecimal intersectionPercent, Version sourceVersion, List<Evidence> evidence) {}

    record Version(UUID id, String label) {}
    record Evidence(String kind, Position position) {}
    record Position(UUID datasetVersionId, UUID featureId) {}
    record MapPosition(UUID datasetVersionId, UUID featureId, JsonNode geometry, CadSource cadSource) {}
    record CadSource(UUID sourceFileId, UUID sourceRegionId, List<String> entityHandles) {}
    record Warning(Group group, String firstLandUseCode, String secondLandUseCode, BigDecimal overlapAreaM2) {}
    record GroupAnalysis(List<Item> items, List<Warning> warnings, List<MapPosition> mapPositions) {}
}
