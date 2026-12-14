package com.hlas.appraisal;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.gis.MapDtos.GeometryRequest;
import com.hlas.gis.MapService;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

@Service
class CaseSpatialService {
    private static final List<String> GROUPS = List.of("CADASTRAL_1997", "CADASTRAL_2014",
            "GENERAL_PLANNING", "ZONING_PLANNING", "LAND_USE_PLANNING");

    private final CaseSpatialRepository repository;
    private final JsonMapper json;
    private final MapService maps;

    CaseSpatialService(CaseSpatialRepository repository, JsonMapper json, MapService maps) {
        this.repository = repository;
        this.json = json;
        this.maps = maps;
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public SavedResult read(UUID owner, UUID caseId) {
        var target = find(owner, caseId, false);
        if (target.input() == null) return new SavedResult(null, List.of());
        var snapshot = repository.latest(caseId, target.input()).orElse(null);
        if (snapshot == null) return new SavedResult(null, List.of());

        List<String> changed = new ArrayList<>();
        for (String group : GROUPS) {
            var current = repository.publishedVersion(group).orElse(null);
            String version = current == null ? "" : current.id().toString();
            JsonNode recorded = snapshot.path("groups").path(group);
            if (!version.equals(recorded.path("versionId").asText(""))
                    || (current != null && current.sourcesReviewed()) != recorded.path("sourcesReviewed").asBoolean()) {
                changed.add(group);
            }
        }
        return new SavedResult(snapshot, List.copyOf(changed));
    }

    @Transactional(isolation = Isolation.REPEATABLE_READ, timeout = 30)
    public SavedResult calculate(UUID owner, UUID caseId, long revision, UUID input) {
        var target = find(owner, caseId, true);
        if (revision != target.revision() || input == null || !Objects.equals(input, target.input())) {
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        }

        ObjectNode snapshot = json.createObjectNode()
                .put("inputId", target.input().toString()).put("revision", revision);
        snapshot.set("groups", analyzeGroups(input, null, null));
        repository.save(caseId, target, snapshot);
        return new SavedResult(snapshot, List.of());
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ, timeout = 30)
    public JsonNode preview(GeometryRequest request) {
        var geometry = maps.validateGeometry(request);
        if (!geometry.valid() || geometry.sourceEwkt() == null) {
            throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT, "Ranh chưa đủ điều kiện phân tích.");
        }
        ObjectNode result = json.createObjectNode();
        result.set("groups", analyzeGroups(null, request.datasetVersionId(), geometry.sourceEwkt()));
        return result;
    }

    private ObjectNode analyzeGroups(UUID input, UUID origin, String ewkt) {
        ObjectNode groups = json.createObjectNode();
        for (String group : GROUPS) {
            var version = repository.publishedVersion(group).orElse(null);
            JsonNode result = version == null || !version.sourcesReviewed()
                    ? null : repository.intersect(input, origin, ewkt, group, version).orElse(null);
            ObjectNode item = groups.putObject(group);
            if (result instanceof ObjectNode analysis) item.setAll(analysis);
            else {
                item.put("status", "INSUFFICIENT_DATA");
                item.putArray("items");
            }
            if (version != null) {
                item.put("versionId", version.id().toString()).put("versionLabel", version.label())
                        .put("sourcesReviewed", version.sourcesReviewed());
                if (version.cadastral()) item.put("verifiedClasses", "PARCEL");
            }
        }
        return groups;
    }

    private CaseSpatialRepository.Target find(UUID owner, UUID caseId, boolean lock) {
        return repository.target(caseId, owner, lock).orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    record SavedResult(JsonNode snapshot, List<String> changedSources) {}
}
