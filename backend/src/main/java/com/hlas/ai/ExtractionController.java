package com.hlas.ai;

import java.util.UUID;

import org.springframework.http.CacheControl;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.ai.ExtractionDtos.ExtractionException;
import com.hlas.ai.ExtractionDtos.Request;
import com.hlas.ai.ExtractionDtos.Result;
import com.hlas.auth.AuthService;

@RestController
@RequestMapping("/api/appraisal/cases/{caseId}/documents/{documentId}/extraction")
class ExtractionController {
    private final AuthService auth;
    private final ExtractionService extraction;

    ExtractionController(AuthService auth, ExtractionService extraction) {
        this.auth = auth;
        this.extraction = extraction;
    }

    @PostMapping
    ResponseEntity<Result> extract(@AuthenticationPrincipal Object principal, @PathVariable UUID caseId,
                                   @PathVariable UUID documentId, @RequestBody Request request) {
        UUID owner = auth.requireAppraisalSpecialist(principal);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(extraction.suggest(owner, caseId, documentId, request));
    }

    @ExceptionHandler(ExtractionException.class)
    ResponseEntity<ProblemDetail> extractionFailure(ExtractionException exception) {
        var failure = exception.failure;
        ProblemDetail details = ProblemDetail.forStatusAndDetail(failure.status, failure.message);
        details.setProperty("code", failure.name());
        return ResponseEntity.status(failure.status).cacheControl(CacheControl.noStore()).body(details);
    }
}
