package com.hlas.appraisal;

import java.util.UUID;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;

import com.hlas.auth.AuthService;
import com.hlas.gis.MapDtos.GeometryRequest;
import tools.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/appraisal")
class CaseSpatialController {
    private final AuthService auth;
    private final CaseSpatialService analysis;

    CaseSpatialController(AuthService auth, CaseSpatialService analysis) {
        this.auth = auth;
        this.analysis = analysis;
    }

    @GetMapping("/cases/{id}/spatial-analysis")
    ResponseEntity<CaseSpatialService.SavedResult> read(@AuthenticationPrincipal Object principal, @PathVariable UUID id) {
        return privateResult(analysis.read(auth.requireAppraisalSpecialist(principal), id));
    }

    @PostMapping("/cases/{id}/spatial-analysis")
    ResponseEntity<CaseSpatialService.SavedResult> calculate(@AuthenticationPrincipal Object principal,
            @PathVariable UUID id, @Valid @RequestBody Run input) {
        return privateResult(analysis.calculate(auth.requireAppraisalSpecialist(principal), id, input.revision(), input.inputId()));
    }

    @PostMapping("/spatial-preview")
    ResponseEntity<JsonNode> preview(@AuthenticationPrincipal Object principal, @Valid @RequestBody GeometryRequest input) {
        auth.requireAppraisalSpecialist(principal);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate()).body(analysis.preview(input));
    }

    private static ResponseEntity<CaseSpatialService.SavedResult> privateResult(CaseSpatialService.SavedResult result) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate()).body(result);
    }

    record Run(@Positive long revision, @NotNull UUID inputId) {}
}
