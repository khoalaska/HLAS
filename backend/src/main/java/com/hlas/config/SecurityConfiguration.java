package com.hlas.config;

import jakarta.servlet.DispatcherType;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.crypto.password.Pbkdf2PasswordEncoder;
import org.springframework.security.web.authentication.HttpStatusEntryPoint;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.context.SecurityContextRepository;
import org.springframework.security.web.csrf.CsrfTokenRepository;
import org.springframework.security.web.csrf.HttpSessionCsrfTokenRepository;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;
import org.springframework.security.web.util.matcher.AnyRequestMatcher;
import org.springframework.security.web.util.matcher.OrRequestMatcher;

@Configuration
@EnableWebSecurity
public class SecurityConfiguration {

    @Bean
    SecurityFilterChain securityFilterChain(HttpSecurity http, SecurityContextRepository contexts,
                                            CsrfTokenRepository csrfTokens) {
        var session = PathPatternRequestMatcher.withDefaults().matcher(HttpMethod.GET, "/api/auth/session");
        var password = PathPatternRequestMatcher.withDefaults().matcher(HttpMethod.POST, "/api/auth/password");
        var accounts = PathPatternRequestMatcher.withDefaults().matcher(HttpMethod.POST, "/api/admin/accounts");
        var unauthorized = new HttpStatusEntryPoint(HttpStatus.UNAUTHORIZED);
        var paths = PathPatternRequestMatcher.withDefaults();
        var appraisal = new OrRequestMatcher(
                paths.matcher(HttpMethod.GET, "/api/maps"),
                paths.matcher(HttpMethod.GET, "/api/map-library"),
                paths.matcher(HttpMethod.GET, "/api/map-library/tiles/{group}/{revision}/{z}/{x}/{y}"),
                paths.matcher(HttpMethod.GET, "/api/map-library/scans/{id}"),
                paths.matcher(HttpMethod.GET, "/api/map-library/vector/{year}"),
                paths.matcher(HttpMethod.GET, "/api/map-library/vector/{year}/search"),
                paths.matcher(HttpMethod.GET, "/api/map-library/vector/{year}/{mapId}/features"),
                paths.matcher(HttpMethod.GET, "/api/map-library/vector/{year}/{mapId}/parcels/{id}"),
                paths.matcher(HttpMethod.GET, "/api/map-library/survey/features"),
                paths.matcher(HttpMethod.GET, "/api/map-library/survey/parcels"),
                paths.matcher(HttpMethod.GET, "/api/map-library/survey/parcels/{id}"),
                paths.matcher(HttpMethod.GET, "/api/map-library/survey/history"),
                paths.matcher(HttpMethod.POST, "/api/map-library/survey/intersection"),
                paths.matcher(HttpMethod.GET, "/api/map-library/survey/sources/{id}"),
                paths.matcher(HttpMethod.GET, "/api/map-versions/{versionId}/parcels"),
                paths.matcher(HttpMethod.GET, "/api/map-versions/{versionId}/parcels/{parcelVersionId}/attributes"),
                paths.matcher(HttpMethod.GET, "/api/map-versions/{versionId}/features"),
                paths.matcher(HttpMethod.GET, "/api/map-versions/{versionId}/scans"),
                paths.matcher(HttpMethod.GET, "/api/map-versions/{versionId}/scans/{sheetId}/content"),
                paths.matcher(HttpMethod.GET, "/api/map-versions/{versionId}/rasters/{rasterId}/content"),
                paths.matcher(HttpMethod.POST, "/api/geometries/validate"),
                paths.matcher(HttpMethod.GET, "/api/evidence/{linkId}"),
                paths.matcher(HttpMethod.GET, "/api/map-originals"),
                paths.matcher(HttpMethod.GET, "/api/map-originals/{id}/content"),
                paths.matcher(HttpMethod.GET, "/api/evidence/{linkId}/content"),
                paths.matcher(HttpMethod.GET, "/api/evidence/{linkId}/preview"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/cases"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases/{caseId}"),
                paths.matcher(HttpMethod.PATCH, "/api/appraisal/cases/{caseId}"),
                paths.matcher(HttpMethod.DELETE, "/api/appraisal/cases/{caseId}"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/spatial-preview"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/cases/{caseId}/planning-analysis"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases/{caseId}/spatial-analysis"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/cases/{caseId}/spatial-analysis"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases/{caseId}/documents"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/cases/{caseId}/documents"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases/{caseId}/documents/{documentId}/content"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases/{caseId}/documents/{documentId}/regions"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/cases/{caseId}/documents/{documentId}/regions"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/cases/{caseId}/documents/{documentId}/extraction"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/working-sessions"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/working-sessions/{id}"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/working-sessions/{id}/documents"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/working-sessions/{id}/documents/{documentId}/next-batch"),
                paths.matcher(HttpMethod.DELETE, "/api/appraisal/working-sessions/{id}/documents/{documentId}"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/working-sessions/{id}/documents/{documentId}/content"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/working-sessions/{sessionId}/save"),
                paths.matcher(HttpMethod.POST, "/api/appraisal/working-sessions/{sessionId}/planning-analysis"),
                paths.matcher(HttpMethod.GET, "/api/appraisal/cases/{caseId}/review-history"));

        http.securityContext(security -> security.securityContextRepository(contexts))
                .csrf(csrf -> csrf.csrfTokenRepository(csrfTokens))
                .requestCache(cache -> cache.disable())
                .exceptionHandling(errors -> errors
                        .defaultAuthenticationEntryPointFor(unauthorized,
                                new OrRequestMatcher(session, password, accounts, appraisal))
                        .defaultAuthenticationEntryPointFor(new HttpStatusEntryPoint(HttpStatus.FORBIDDEN),
                                AnyRequestMatcher.INSTANCE))
                .logout(logout -> logout.logoutUrl("/api/auth/logout")
                        .logoutSuccessHandler((request, response, authentication) ->
                                response.setStatus(HttpStatus.NO_CONTENT.value())));
        http.authorizeHttpRequests(requests -> requests
                .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                .requestMatchers(HttpMethod.GET, "/api/health", "/api/auth/csrf").permitAll()
                .requestMatchers(HttpMethod.POST, "/api/auth/login").permitAll()
                .requestMatchers(session, password, accounts, appraisal).authenticated()
                .anyRequest().denyAll());

        return http.build();
    }

    @Bean
    SecurityContextRepository securityContextRepository() {
        return new HttpSessionSecurityContextRepository();
    }

    @Bean
    CsrfTokenRepository csrfTokenRepository() {
        return new HttpSessionCsrfTokenRepository();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8();
    }
}
