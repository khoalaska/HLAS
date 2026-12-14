package com.hlas.document;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextImpl;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.auth.AuthService;
import com.hlas.config.SecurityConfiguration;
import com.hlas.document.DocumentDtos.CaseDocument;

import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest({CaseDocumentController.class, EvidenceDocumentController.class})
@Import(SecurityConfiguration.class)
class DocumentEndpointTest {
    private static final UUID CASE_ID = UUID.fromString("fe876258-bcbc-4c2a-88f8-021210fdcd62");
    private static final UUID DOCUMENT_ID = UUID.fromString("40be4dfc-f6f2-42d3-b453-a4f40ce794b4");
    private static final UUID OFFICER_ID = UUID.fromString("4be525fe-fa49-4bba-9af9-a55b63acc727");
    private static final String DOCUMENTS = "/api/appraisal/cases/{caseId}/documents";
    private static final String EVIDENCE = "/api/evidence/{linkId}";

    @Autowired MockMvc mvc;
    @MockitoBean AuthService auth;
    @MockitoBean CaseDocumentService cases;
    @MockitoBean EvidenceDocumentService evidence;

    @Test
    void anonymousCallerCannotOpenCaseAttachmentOrEvidence() throws Exception {
        mvc.perform(get(DOCUMENTS + "/{documentId}/content", CASE_ID, DOCUMENT_ID))
                .andExpect(status().isUnauthorized());
        mvc.perform(get(EVIDENCE + "/content", DOCUMENT_ID)).andExpect(status().isUnauthorized());
        verifyNoInteractions(cases, evidence);
    }

    @Test
    void blocksUploadWithoutCsrfBeforeCallingTheService() throws Exception {
        var file = new MockMultipartFile("file", "mau.pdf", "application/pdf", new byte[]{1});
        mvc.perform(multipart(DOCUMENTS, CASE_ID).file(file).session(session())
                        .param("documentType", "Trích đo").param("provider", "Kiểm thử"))
                .andExpect(status().isForbidden());
        verifyNoInteractions(cases);
    }

    @Test
    void blocksNonSpecialistBeforeResolvingEvidence() throws Exception {
        when(auth.requireAppraisalSpecialist("principal-fixture"))
                .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN));
        mvc.perform(get(EVIDENCE, DOCUMENT_ID).session(session())).andExpect(status().isForbidden());
        verifyNoInteractions(evidence);
    }

    @Test
    void returnsNotFoundForDocumentOutsideTheRequestedCaseOrOwner() throws Exception {
        when(auth.requireAppraisalSpecialist("principal-fixture")).thenReturn(OFFICER_ID);
        when(cases.content(OFFICER_ID, CASE_ID, DOCUMENT_ID))
                .thenThrow(new ResponseStatusException(HttpStatus.NOT_FOUND));
        mvc.perform(get(DOCUMENTS + "/{documentId}/content", CASE_ID, DOCUMENT_ID).session(session()))
                .andExpect(status().isNotFound());
    }

    @Test
    void returnsDisplayMetadataWithoutStorageKeys() throws Exception {
        when(auth.requireAppraisalSpecialist("principal-fixture")).thenReturn(OFFICER_ID);
        when(cases.list(OFFICER_ID, CASE_ID)).thenReturn(List.of(new CaseDocument(DOCUMENT_ID, "mau.pdf",
                "application/pdf", 400, "Trích đo", "Kiểm thử", 2, OffsetDateTime.parse("2026-01-01T12:00:00Z"))));
        mvc.perform(get(DOCUMENTS, CASE_ID).session(session())).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].originalName").value("mau.pdf"))
                .andExpect(jsonPath("$[0].pageCount").value(2))
                .andExpect(jsonPath("$[0].storageKey").doesNotExist())
                .andExpect(jsonPath("$[0].path").doesNotExist());
    }

    private static MockHttpSession session() {
        var session = new MockHttpSession();
        var authentication = UsernamePasswordAuthenticationToken.authenticated("principal-fixture", null, List.of());
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY,
                new SecurityContextImpl(authentication));
        return session;
    }
}
