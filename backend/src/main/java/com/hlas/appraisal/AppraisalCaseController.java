package com.hlas.appraisal;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Size;
import jakarta.validation.constraints.Positive;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.bind.annotation.RestControllerAdvice;

import com.hlas.appraisal.AppraisalCaseDtos.CaseDetail;
import com.hlas.appraisal.AppraisalCaseDtos.CasePage;
import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.SaveCase;
import com.hlas.ai.TemporaryAppraisalSessionService;
import com.hlas.auth.AuthService;
import com.hlas.gis.MapDtos.GeometryRequest;
import com.hlas.gis.MapService;

@RestController
@RequestMapping("/api/appraisal/cases")
class AppraisalCaseController {
    private final AuthService auth;
    private final AppraisalCaseService cases;

    AppraisalCaseController(AuthService auth, AppraisalCaseService cases) {
        this.auth = auth;
        this.cases = cases;
    }

    @GetMapping
    CasePage list(Authentication authentication, @RequestParam(required = false) @Size(max = 100) String query,
                  @RequestParam(required = false) CaseStatus status, @RequestParam(required = false) UUID cursor,
                  @RequestParam(required = false) Instant updatedFrom, @RequestParam(required = false) Instant updatedBefore) {
        return cases.list(actor(authentication), query, status, updatedFrom, updatedBefore, cursor);
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    CaseDetail create(Authentication authentication, @Valid @RequestBody SaveCase input) {
        return cases.create(actor(authentication), input);
    }

    @GetMapping("/{id}")
    CaseDetail get(Authentication authentication, @PathVariable UUID id) {
        return cases.get(actor(authentication), id);
    }

    @PatchMapping("/{id}")
    CaseDetail update(Authentication authentication, @PathVariable UUID id, @Valid @RequestBody SaveCase input) {
        return cases.update(actor(authentication), id, input);
    }

    @DeleteMapping("/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void archive(Authentication authentication, @PathVariable UUID id, @RequestParam @Positive long revision) {
        cases.archive(actor(authentication), id, revision);
    }

    private UUID actor(Authentication authentication) {
        return auth.requireAppraisalSpecialist(authentication == null ? null : authentication.getPrincipal());
    }
}

@RestController
@RequestMapping("/api/appraisal/cases/{id}/planning-analysis")
class PlanningAnalysisController {
    private final AuthService auth;
    private final PlanningAnalysisService planning;
    private final org.springframework.jdbc.core.simple.JdbcClient jdbc;

    PlanningAnalysisController(AuthService auth, PlanningAnalysisService planning,
                               org.springframework.jdbc.core.simple.JdbcClient jdbc) {
        this.auth = auth;
        this.planning = planning;
        this.jdbc = jdbc;
    }

    @PostMapping
    PlanningAnalysisDtos.Result analyze(Authentication authentication, @PathVariable UUID id,
                                        @Valid @RequestBody PlanningAnalysisDtos.Request request) {
        UUID actor = auth.requireAppraisalSpecialist(authentication == null ? null : authentication.getPrincipal());
        boolean active = jdbc.sql("""
                SELECT EXISTS (SELECT 1 FROM hlas.appraisal_cases
                    WHERE id = :id AND owner_id = :owner AND archived_at IS NULL)
                """).param("id", id).param("owner", actor).query(Boolean.class).single();
        if (!active) throw new org.springframework.web.server.ResponseStatusException(HttpStatus.NOT_FOUND);
        return planning.analyze(actor, id, request);
    }
}

@RestController
@RequestMapping("/api/appraisal")
class WorkingCaseController {
    private final AuthService auth;
    private final WorkingCasePersistence persistence;
    private final TemporaryAppraisalSessionService sessions;
    private final PlanningAnalysisService planning;
    private final MapService maps;

    WorkingCaseController(AuthService auth, WorkingCasePersistence persistence, TemporaryAppraisalSessionService sessions,
                          PlanningAnalysisService planning, MapService maps) {
        this.auth = auth;
        this.persistence = persistence;
        this.sessions = sessions;
        this.planning = planning;
        this.maps = maps;
    }

    @PostMapping("/working-sessions/{sessionId}/planning-analysis")
    PlanningAnalysisDtos.Result analyzeWorking(Authentication authentication, @PathVariable UUID sessionId,
                                                @Valid @RequestBody PlanningAnalysisDtos.WorkingRequest request) {
        UUID owner = auth.requireAppraisalSpecialist(authentication.getPrincipal());
        sessions.verifyRevision(owner, sessionId, request.sessionRevision());
        var coordinates = request.coordinates();
        var validated = maps.validateGeometry(new GeometryRequest(coordinates.datasetVersionId(), coordinates.srid(),
                coordinates.axisOrder(), coordinates.points()));
        if (!validated.valid()) throw new org.springframework.web.server.ResponseStatusException(
                HttpStatus.UNPROCESSABLE_CONTENT, "Tọa độ chưa đủ điều kiện phân tích.");
        var result = planning.analyzeWorking(request.sessionRevision(), coordinates.datasetVersionId(),
                validated.sourceEwkt(), request.versions());
        sessions.verifyRevision(owner, sessionId, request.sessionRevision());
        return result;
    }

    @PostMapping("/working-sessions/{sessionId}/save")
    CaseDetail save(Authentication authentication, @PathVariable UUID sessionId,
                    @Valid @RequestBody WorkingCasePersistence.Commit request) {
        return persistence.save(auth.requireAppraisalSpecialist(authentication.getPrincipal()), sessionId, request);
    }

    @GetMapping("/cases/{caseId}/review-history")
    List<WorkingCasePersistence.ReviewEvidence> history(Authentication authentication, @PathVariable UUID caseId) {
        return persistence.history(auth.requireAppraisalSpecialist(authentication.getPrincipal()), caseId);
    }
}

@RestControllerAdvice(assignableTypes = {AppraisalCaseController.class, WorkingCaseController.class})
class AppraisalPayloadErrors {
    @ExceptionHandler({MethodArgumentNotValidException.class, HttpMessageNotReadableException.class})
    ResponseEntity<Void> invalidPayload() {
        // Không ghi giá trị khai báo bị từ chối vào log.
        return ResponseEntity.badRequest().build();
    }
}
