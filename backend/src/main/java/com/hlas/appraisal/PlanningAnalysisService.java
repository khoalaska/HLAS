package com.hlas.appraisal;

import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.function.BiFunction;
import java.util.Objects;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import static com.hlas.appraisal.PlanningAnalysisDtos.*;

@Service
class PlanningAnalysisService {
    private final PlanningAnalysisRepository repository;

    PlanningAnalysisService(PlanningAnalysisRepository repository) {
        this.repository = repository;
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ, timeout = 15)
    public Result analyze(UUID owner, UUID caseId, Request request) {
        var target = repository.findTarget(owner, caseId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (target.revision() != request.revision() || !Objects.equals(target.inputId(), request.inputId())) {
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        }

        return calculate(caseId, target.revision(), target.inputId(), request.versions(),
                (group, version) -> target.inputId() == null ? null
                        : repository.analyze(target.inputId(), group, version).orElse(null));
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ, timeout = 15)
    public Result analyzeWorking(long revision, UUID datasetVersionId, String sourceEwkt, Map<Group, UUID> versions) {
        return calculate(null, revision, null, versions, (group, version) ->
                repository.analyzeWorking(datasetVersionId, sourceEwkt, group, version).orElse(null));
    }

    private Result calculate(UUID caseId, long revision, UUID inputId, Map<Group, UUID> versions,
                             BiFunction<Group, UUID, GroupAnalysis> evaluate) {
        var results = new EnumMap<Group, GroupResult>(Group.class);
        List<Warning> warnings = new ArrayList<>();
        List<MapPosition> positions = new ArrayList<>();
        for (var entry : versions.entrySet()) {
            Group group = entry.getKey();
            UUID versionId = entry.getValue();
            var analysis = versionId == null ? null : evaluate.apply(group, versionId);
            if (analysis == null) {
                results.put(group, new GroupResult(Status.INSUFFICIENT_DATA, null));
            } else {
                results.put(group, new GroupResult(Status.ANALYZED, analysis.items()));
                warnings.addAll(analysis.warnings());
                positions.addAll(analysis.mapPositions());
            }
        }
        return new Result(caseId, revision, inputId, results, warnings, positions);
    }
}
