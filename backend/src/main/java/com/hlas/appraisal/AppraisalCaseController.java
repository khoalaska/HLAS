package com.hlas.appraisal;

import java.util.UUID;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Size;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.appraisal.AppraisalCaseDtos.CaseDetail;
import com.hlas.appraisal.AppraisalCaseDtos.CasePage;
import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.SaveCase;
import com.hlas.auth.AuthService;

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
                  @RequestParam(required = false) CaseStatus status, @RequestParam(required = false) UUID cursor) {
        return cases.list(actor(authentication), query, status, cursor);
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

    private UUID actor(Authentication authentication) {
        return auth.requireAppraisalSpecialist(authentication == null ? null : authentication.getPrincipal());
    }
}
