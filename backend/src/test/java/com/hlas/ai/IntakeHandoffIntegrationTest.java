package com.hlas.ai;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;

import com.hlas.auth.AuthService;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@EnabledIfEnvironmentVariable(named = "HLAS_INTAKE_TEST_URL",
        matches = "jdbc:postgresql://127\\.0\\.0\\.1:[0-9]+/hlas_intake_test")
@SpringBootTest(properties = {
        "spring.datasource.url=${HLAS_INTAKE_TEST_URL}",
        "spring.datasource.username=${HLAS_INTAKE_TEST_USER}",
        "spring.datasource.password=${HLAS_INTAKE_TEST_PASSWORD}",
        "hlas.document.storage-root=${HLAS_INTAKE_TEST_STORAGE}"
})
@AutoConfigureMockMvc
@Transactional
class IntakeHandoffIntegrationTest {
    private static final String CASES = "/api/appraisal/cases";
    private static final String POINTS = "2329874.10 668874.1\n2329875.2 668874.2\n2329874.3 668875.3";
    private final UUID owner = UUID.randomUUID();
    private final MockHttpSession session = new MockHttpSession();
    private String csrf;

    @Autowired JdbcClient jdbc;
    @Autowired ObjectMapper json;
    @Autowired MockMvc mvc;
    @Autowired TemporaryAppraisalSessionService sessions;
    @MockitoBean AuthService auth;

    @BeforeEach
    void syntheticSpecialist() throws Exception {
        assertThat(jdbc.sql("SELECT current_database()").query(String.class).single()).isEqualTo("hlas_intake_test");
        jdbc.sql("""
                INSERT INTO hlas.users (id, username, password_hash, full_name, role)
                VALUES (:owner, 'test-' || :owner, 'disabled', 'Synthetic', 'APPRAISAL_SPECIALIST')
                """).param("owner", owner).update();
        var token = UsernamePasswordAuthenticationToken.authenticated("fixture-session", null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY, new SecurityContextImpl(token));
        when(auth.requireAppraisalSpecialist("fixture-session")).thenReturn(owner);
        var response = mvc.perform(get("/api/auth/csrf").session(session)).andExpect(status().isOk()).andReturn();
        csrf = json.readTree(response.getResponse().getContentAsByteArray()).path("token").asText();
    }

    @Test
    void persistsReviewedPdfAndHandsOffOrderedPointsWithoutInventingGeometry() throws Exception {
        var start = sessions.create(owner);
        byte[] pdf = ExtractionEndpointTest.textPdf(
                List.of("Đơn đăng ký đất đai", "2. Thửa đất đăng ký", "c) Diện tích: 452 m2"),
                List.of("Bản trích đo địa chính", "STT X Y", "1 2329874,10 668874.1", "2 2329875,2 668874.2",
                        "3 2329874,3 668875.3", "1 2329874,10 668874.1"));
        var upload = sessions.upload(owner, start.id(), start.revision(),
                new MockMultipartFile("file", "synthetic.pdf", MediaType.APPLICATION_PDF_VALUE, pdf));
        var first = sessions.nextBatch(owner, start.id(), upload.documentId(), upload.session().revision());
        var last = sessions.nextBatch(owner, start.id(), upload.documentId(), first.revision());
        var table = Map.of("documentId", upload.documentId(), "batch", 1, "item", 0, "field", "COORDINATES",
                "value", "Tọa độ đã đối chiếu");
        var form = json.createObjectNode().put("title", "Synthetic").put("status", "IN_PROGRESS")
                .put("resumeStep", "COORDINATE_REVIEW").put("coordinateDraft", POINTS);
        var intake = form.putObject("intake").put("applicantName", "Người tổng hợp");
        var land = intake.putArray("landTypes");
        land.addObject().put("landType", "Đất ở").put("areaM2", "100");
        land.addObject().put("landType", "Đất trồng cây").put("areaM2", "352");
        var payload = Map.of("sessionRevision", last.revision(), "form", form, "reviews", List.of(table));
        var saved = mvc.perform(post("/api/appraisal/working-sessions/{id}/save", start.id())
                        .session(session).header("X-CSRF-TOKEN", csrf).contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsBytes(payload)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.coordinateDraft").value(POINTS))
                .andExpect(jsonPath("$.coordinates").doesNotExist())
                .andExpect(jsonPath("$.reviewDocuments[0].completedPages").value(2))
                .andExpect(jsonPath("$.reviewDocuments[0].batches[0].pageReadings[0].category").isNotEmpty())
                .andExpect(jsonPath("$.reviewDocuments[0].batches[0].pageReadings[0].originalText").doesNotExist())
                .andReturn();
        var details = json.readTree(saved.getResponse().getContentAsByteArray());
        String path = CASES + "/" + details.path("id").asText();
        mvc.perform(get(path + "/review-history").session(session)).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].confirmedValue").value(POINTS)).andExpect(jsonPath("$[0].locator.page").value(2));
        form.put("revision", details.path("revision").asLong()).put("title", "Edited");
        mvc.perform(patch(path).session(session).header("X-CSRF-TOKEN", csrf).contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(form))).andExpect(status().isOk());
        mvc.perform(get(path).session(session)).andExpect(status().isOk()).andExpect(jsonPath("$.title").value("Edited"))
                .andExpect(jsonPath("$.coordinateDraft").value(POINTS)).andExpect(jsonPath("$.coordinates").doesNotExist())
                .andExpect(jsonPath("$.intake.landTypes[1].areaM2").value("352"));
    }

    @Test
    void rejectsIncompleteDuplicateOrNonNumericPointsBeforeCreatingCase() throws Exception {
        for (String draft : List.of("1 2\n3 4", "1 2\n3 4\n1.0 2", "1 2\n3 4\n5 NaN", "1 2\n3 4\n5 ")) {
            var form = Map.of("title", "Synthetic", "status", "IN_PROGRESS", "resumeStep", "COORDINATE_REVIEW",
                    "coordinateDraft", draft);
            mvc.perform(post(CASES).session(session).header("X-CSRF-TOKEN", csrf).contentType(MediaType.APPLICATION_JSON)
                    .content(json.writeValueAsBytes(form))).andExpect(status().is(422));
        }
        assertThat(jdbc.sql("SELECT count(*) FROM hlas.appraisal_cases WHERE owner_id = :owner")
                .param("owner", owner).query(Long.class).single()).isZero();
    }
}
