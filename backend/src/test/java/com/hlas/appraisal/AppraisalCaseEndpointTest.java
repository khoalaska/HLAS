package com.hlas.appraisal;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

import com.hlas.appraisal.AppraisalCaseDtos.CaseDetail;
import com.hlas.appraisal.AppraisalCaseDtos.CaseStatus;
import com.hlas.appraisal.AppraisalCaseDtos.SaveCase;
import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.http.HttpStatus.CONFLICT;
import static org.springframework.http.HttpStatus.FORBIDDEN;
import static org.springframework.http.HttpStatus.NOT_FOUND;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(AppraisalCaseController.class)
@Import({SecurityConfiguration.class, CoreCsrfTestController.class})
class AppraisalCaseEndpointTest {
    private static final String BASE = "/api/appraisal/cases";
    private static final UUID ACTOR = UUID.fromString("00000000-0000-0000-0000-000000000010");
    private static final UUID CASE_ID = UUID.fromString("00000000-0000-0000-0000-000000000011");

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @MockitoBean AuthService auth;
    @MockitoBean AppraisalCaseService cases;

    @Test
    void rejectsUnauthenticatedReadsAndWritesWithoutCsrf() throws Exception {
        mvc.perform(get(BASE)).andExpect(status().isUnauthorized());
        mvc.perform(post(BASE).session(session()).contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isForbidden());
        verifyNoInteractions(cases);
    }

    @Test
    void rejectsRoleOrPasswordPolicyBeforeReadingCase() throws Exception {
        when(auth.requireAppraisalSpecialist("fixture-session")).thenThrow(new ResponseStatusException(FORBIDDEN));
        mvc.perform(get(BASE + "/" + CASE_ID).session(session())).andExpect(status().isForbidden());
        verifyNoInteractions(cases);
    }

    @Test
    void protectsCaseLookupAndReportsRevisionConflict() throws Exception {
        MockHttpSession session = session();
        when(auth.requireAppraisalSpecialist("fixture-session")).thenReturn(ACTOR);
        when(cases.get(ACTOR, CASE_ID)).thenThrow(new ResponseStatusException(NOT_FOUND));
        mvc.perform(get(BASE + "/" + CASE_ID).session(session)).andExpect(status().isNotFound());

        when(cases.update(eq(ACTOR), eq(CASE_ID), any(SaveCase.class))).thenThrow(new ResponseStatusException(CONFLICT));
        mvc.perform(patch(BASE + "/" + CASE_ID).session(session).header("X-CSRF-TOKEN", csrf(session))
                .contentType(MediaType.APPLICATION_JSON).content("""
                        {"title":"Hồ sơ tổng hợp","status":"DRAFT","revision":1}
                        """)).andExpect(status().isConflict());
    }

    @Test
    void archiveRequiresCsrfAndPassesOwnerAndRevision() throws Exception {
        MockHttpSession session = session();
        when(auth.requireAppraisalSpecialist("fixture-session")).thenReturn(ACTOR);
        mvc.perform(delete(BASE + "/" + CASE_ID).param("revision", "3").session(session))
                .andExpect(status().isForbidden());
        mvc.perform(delete(BASE + "/" + CASE_ID).param("revision", "3").session(session)
                .header("X-CSRF-TOKEN", csrf(session))).andExpect(status().isNoContent());
        org.mockito.Mockito.verify(cases).archive(ACTOR, CASE_ID, 3L);
    }

    @Test
    void createsDraftAndRejectsCompletingWithoutReport() throws Exception {
        MockHttpSession session = session();
        when(auth.requireAppraisalSpecialist("fixture-session")).thenReturn(ACTOR);
        when(cases.create(eq(ACTOR), any(SaveCase.class))).thenReturn(new CaseDetail(CASE_ID, "HLAS-1",
                "Hồ sơ tổng hợp", null, null, null, CaseStatus.DRAFT, 1, null, null, null, null, null, null, null, null, null, Map.of(), null, null, null, List.of()));
        String token = csrf(session);
        mvc.perform(post(BASE).session(session).header("X-CSRF-TOKEN", token).contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"title":"Hồ sơ tổng hợp","status":"DRAFT"}
                        """)).andExpect(status().isCreated()).andExpect(jsonPath("$.status").value("DRAFT"));
        mvc.perform(patch(BASE + "/" + CASE_ID).session(session).header("X-CSRF-TOKEN", token)
                .contentType(MediaType.APPLICATION_JSON).content("""
                        {"title":"Hồ sơ tổng hợp","status":"COMPLETED","revision":1}
                        """)).andExpect(status().isBadRequest());
    }

    @Test
    void rejectsIncompleteParcelReferenceBeforeSavingIntake() throws Exception {
        MockHttpSession session = session();
        when(auth.requireAppraisalSpecialist("fixture-session")).thenReturn(ACTOR);
        mvc.perform(post(BASE).session(session).header("X-CSRF-TOKEN", csrf(session))
                .contentType(MediaType.APPLICATION_JSON).content("""
                        {"title":"Hồ sơ tổng hợp","status":"DRAFT","intake":{
                          "applicantName":"Chuyên viên thử nghiệm",
                          "parcels1997":[{"sheetNumber":"P3","parcelNumber":""}]
                        }}
                        """))
                .andExpect(status().isBadRequest());
        verifyNoInteractions(cases);
    }

    private MockHttpSession session() {
        MockHttpSession session = new MockHttpSession();
        var token = UsernamePasswordAuthenticationToken.authenticated("fixture-session", null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY, new SecurityContextImpl(token));
        return session;
    }

    private String csrf(MockHttpSession session) throws Exception {
        MvcResult result = mvc.perform(get("/api/auth/csrf").session(session))
                .andExpect(status().isOk()).andReturn();
        return json.readTree(result.getResponse().getContentAsString()).path("token").asText();
    }
}
