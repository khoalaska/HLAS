package com.hlas.auth;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import com.hlas.auth.UserRepository.Account;

@RestController
class AuthController {
    private final AuthService auth;
    private final AuthSessionService sessions;

    AuthController(AuthService auth, AuthSessionService sessions) {
        this.auth = auth;
        this.sessions = sessions;
    }

    @GetMapping("/api/auth/csrf")
    CsrfResponse csrf(CsrfToken token) {
        return new CsrfResponse(token.getToken());
    }

    @GetMapping("/api/auth/session")
    SessionResponse session(Authentication authentication) {
        Account account = requireAccount(authentication);
        return new SessionResponse(account.role(), account.mustChangePassword());
    }

    @PostMapping("/api/auth/login")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void login(@RequestBody LoginRequest input, HttpServletRequest request, HttpServletResponse response) {
        Account account = auth.login(input.username(), input.password());
        sessions.establishSession(account, request, response);
    }

    @PostMapping("/api/auth/password")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void changePassword(@RequestBody PasswordRequest input, Authentication authentication,
                        HttpServletRequest request, HttpServletResponse response) {
        Account account = auth.changePassword(requireAccount(authentication), input.currentPassword(), input.newPassword());
        sessions.establishSession(account, request, response);
    }

    @PostMapping("/api/admin/accounts")
    @ResponseStatus(HttpStatus.CREATED)
    void createAccount(@RequestBody AccountRequest input, Authentication authentication) {
        auth.createAccount(requireAccount(authentication), input.username(), input.displayName(),
                input.role(), input.temporaryPassword());
    }

    private Account requireAccount(Authentication authentication) {
        if (authentication == null) {
            return auth.requireAccount(null);
        }
        return auth.requireAccount(authentication.getPrincipal());
    }

    record CsrfResponse(String token) {}
    record SessionResponse(String role, boolean mustChangePassword) {}
    record LoginRequest(String username, String password) {}
    record PasswordRequest(String currentPassword, String newPassword) {}
    record AccountRequest(String username, String displayName, String role, String temporaryPassword) {}
}
