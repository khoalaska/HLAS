package com.hlas.auth;

import java.time.Instant;
import java.util.Locale;
import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import com.hlas.auth.UserRepository.Account;

@Service
public class AuthService {
    private static final Logger LOGGER = LoggerFactory.getLogger(AuthService.class);
    private static final int MIN_NEW_PASSWORD_LENGTH = 6;
    private static final int MAX_PASSWORD_LENGTH = 128;

    private final UserRepository users;
    private final PasswordEncoder passwords;
    private final String dummyHash;

    AuthService(UserRepository users, PasswordEncoder passwords) {
        this.users = users;
        this.passwords = passwords;
        this.dummyHash = passwords.encode(UUID.randomUUID().toString());
    }

    Account login(String username, String password) {
        String normalized = normalize(username);
        if (normalized.isEmpty() || normalized.length() > 100 || !validLength(password, 1)) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        Account account = users.findByUsername(normalized).orElse(null);
        String hash = dummyHash;
        if (account != null) {
            hash = account.passwordHash();
        }
        boolean matches = matchesStoredPassword(password, hash);
        if (!matches || account == null || !"ACTIVE".equals(account.status())) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        return account;
    }

    Account requireAccount(Object principal) {
        if (!(principal instanceof SessionAccount session)) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        return users.findById(session.id())
                .filter(account -> "ACTIVE".equals(account.status()))
                .filter(account -> account.updatedAt().equals(session.updatedAt()))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
    }

    public UUID requireAppraisalSpecialist(Object principal) {
        Account account = requireAccount(principal);
        if (account.mustChangePassword() || !"APPRAISAL_SPECIALIST".equals(account.role())) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
        return account.id();
    }

    Account changePassword(Account account, String currentPassword, String newPassword) {
        if (!validLength(currentPassword, 1) || !validLength(newPassword, MIN_NEW_PASSWORD_LENGTH)
                || currentPassword.equals(newPassword) || !matchesStoredPassword(currentPassword, account.passwordHash())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return users.updatePassword(account, passwords.encode(newPassword))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
    }

    void createAccount(Account actor, String username, String displayName, String role, String temporaryPassword) {
        if (actor.mustChangePassword() || !"ADMIN".equals(actor.role())) {
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
        try {
            insertAccount(username, displayName, role, temporaryPassword);
        } catch (DuplicateKeyException exception) {
            throw new ResponseStatusException(HttpStatus.CONFLICT);
        }
    }

    @Transactional
    public void provisionFirstAdmin(String username, String password) {
        if (users.isEmptyForProvisioning()) {
            insertAccount(username, "Quản trị viên", "ADMIN", password);
        }
    }

    private void insertAccount(String username, String displayName, String role, String password) {
        String normalized = normalize(username);
        if (!normalized.matches("[a-z0-9._-]{1,100}") || displayName == null
                || displayName.isBlank() || displayName.strip().length() > 255
                || !("ADMIN".equals(role) || "APPRAISAL_SPECIALIST".equals(role))
                || !validLength(password, MIN_NEW_PASSWORD_LENGTH)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        users.insert(normalized, displayName.strip(), passwords.encode(password), role);
    }

    private boolean matchesStoredPassword(String password, String hash) {
        if (!hasExpectedHashFormat(hash)) {
            LOGGER.warn("Mã băm mật khẩu lưu trữ sai định dạng.");

            // Giữ một lần so khớp PBKDF2 như khi tài khoản không tồn tại.
            passwords.matches(password, dummyHash);
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        return passwords.matches(password, hash);
    }

    private boolean hasExpectedHashFormat(String hash) {
        if (hash == null || hash.length() != dummyHash.length()) {
            return false;
        }

        for (int index = 0; index < hash.length(); index++) {
            if (Character.digit(hash.charAt(index), 16) < 0) {
                return false;
            }
        }
        return true;
    }

    private static String normalize(String username) {
        if (username == null) {
            return "";
        }
        return username.strip().toLowerCase(Locale.ROOT);
    }

    private static boolean validLength(String password, int minimum) {
        return password != null && password.length() >= minimum && password.length() <= MAX_PASSWORD_LENGTH;
    }

    record SessionAccount(UUID id, Instant updatedAt) implements java.io.Serializable {
    }
}
