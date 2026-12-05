package com.hlas.appraisal;

import java.util.Map;

import org.springframework.boot.test.context.TestComponent;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@TestComponent
@RestController
class CoreCsrfTestController {
    @GetMapping("/api/auth/csrf")
    Map<String, String> token(CsrfToken token) {
        return Map.of("token", token.getToken());
    }
}
