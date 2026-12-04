package com.hlas.auth;

import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

import com.hlas.auth.UserRepository.Account;
import com.hlas.config.SecurityConfiguration;
import tools.jackson.databind.ObjectMapper;

import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(AuthController.class)
@Import({AuthService.class, AuthSessionService.class, SecurityConfiguration.class})
class AuthEndpointTest {
    private static final String LOGIN = """
            {"username":"example","password":"temporary-test-password"}
            """;
    private static final String CREATE = """
            {"username":"new-user","displayName":"Test User","role":"APPRAISAL_SPECIALIST",
             "temporaryPassword":"test06"}
            """;

    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired PasswordEncoder passwords;
    @MockitoBean UserRepository users;

    @Test
    void requiresCsrfForLoginAndReturnsUnauthorizedWithoutSession() throws Exception {
        mvc.perform(get("/api/auth/session")).andExpect(status().isUnauthorized());
        mvc.perform(post("/api/auth/login").contentType(MediaType.APPLICATION_JSON).content(LOGIN))
                .andExpect(status().isForbidden());
    }

    @Test
    void rejectsLockedAccountWithTheSameStatusAsUnknownAccount() throws Exception {
        MockHttpSession session = new MockHttpSession();
        Account locked = account("ADMIN", "LOCKED", false);
        send(session, "/api/auth/login", LOGIN, 401);
        when(users.findByUsername("example")).thenReturn(Optional.of(locked));
        send(session, "/api/auth/login", LOGIN, 401);
    }

    @Test
    void createsAccountOnlyWithAnActiveAdminSession() throws Exception {
        MockHttpSession session = signIn(account("ADMIN", "ACTIVE", false));
        mvc.perform(get("/api/auth/session").session(session))
                .andExpect(status().isOk()).andExpect(jsonPath("$.role").value("ADMIN"));
        send(session, "/api/admin/accounts", CREATE.replace("test06", "tes05"), 400);
        send(session, "/api/admin/accounts", CREATE, 201);
        verify(users).insert(eq("new-user"), eq("Test User"), anyString(), eq("APPRAISAL_SPECIALIST"));
        send(session, "/api/auth/logout", "{}", 204);
        mvc.perform(get("/api/auth/session")).andExpect(status().isUnauthorized());
    }

    @Test
    void deniesCreationForUserAndInvalidatesChangedAccountSession() throws Exception {
        Account user = account("APPRAISAL_SPECIALIST", "ACTIVE", false);
        MockHttpSession session = signIn(user);
        send(session, "/api/admin/accounts", CREATE, 403);
        when(users.findById(user.id())).thenReturn(Optional.of(new Account(user.id(), user.passwordHash(),
                user.role(), "LOCKED", false, user.updatedAt().plusSeconds(1))));
        mvc.perform(get("/api/auth/session").session(session)).andExpect(status().isUnauthorized());
    }

    @Test
    void temporaryAdminMustChangePasswordBeforeCreatingAccounts() throws Exception {
        Account temporary = account("ADMIN", "ACTIVE", true);
        MockHttpSession session = signIn(temporary);
        mvc.perform(get("/api/auth/session").session(session))
                .andExpect(jsonPath("$.mustChangePassword").value(true));
        send(session, "/api/admin/accounts", CREATE, 403);
        Account changed = new Account(temporary.id(), "updated", "ADMIN", "ACTIVE", false,
                temporary.updatedAt().plusSeconds(1));
        when(users.updatePassword(eq(temporary), anyString())).thenReturn(Optional.of(changed));
        send(session, "/api/auth/password", """
                {"currentPassword":"temporary-test-password","newPassword":"tes05"}
                """, 400);
        send(session, "/api/auth/password", """
                {"currentPassword":"temporary-test-password","newPassword":"test06"}
                """, 204);
        when(users.findById(temporary.id())).thenReturn(Optional.of(changed));
        mvc.perform(get("/api/auth/session").session(session))
                .andExpect(jsonPath("$.mustChangePassword").value(false));
    }

    private Account account(String role, String status, boolean temporary) {
        return new Account(UUID.randomUUID(), passwords.encode("temporary-test-password"),
                role, status, temporary, Instant.now());
    }

    private MockHttpSession signIn(Account account) throws Exception {
        when(users.findByUsername("example")).thenReturn(Optional.of(account));
        when(users.findById(account.id())).thenReturn(Optional.of(account));
        MockHttpSession session = new MockHttpSession();
        String previousId = session.getId();
        send(session, "/api/auth/login", LOGIN, 204);
        assertNotEquals(previousId, session.getId());
        return session;
    }

    private void send(MockHttpSession session, String path, String body, int expectedStatus) throws Exception {
        var response = mvc.perform(get("/api/auth/csrf").session(session))
                .andExpect(status().isOk()).andReturn().getResponse();
        String token = json.readTree(response.getContentAsString()).path("token").asText();
        mvc.perform(post(path).session(session).header("X-CSRF-TOKEN", token)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().is(expectedStatus));
    }
}
