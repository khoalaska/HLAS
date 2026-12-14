package com.hlas.auth;

import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

@Repository
class UserRepository {
    private static final String FIND_USER = """
            SELECT id, password_hash, role, status, must_change_password, updated_at
            FROM hlas.users
            """;

    private static final RowMapper<Account> ACCOUNT_MAPPER = (row, index) -> new Account(
            row.getObject("id", UUID.class), row.getString("password_hash"),
            row.getString("role"), row.getString("status"),
            row.getBoolean("must_change_password"), row.getTimestamp("updated_at").toInstant());

    private final JdbcTemplate jdbc;

    UserRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    Optional<Account> findByUsername(String username) {
        return jdbc.query(FIND_USER + " WHERE username = ?", ACCOUNT_MAPPER, username).stream().findFirst();
    }

    Optional<Account> findById(UUID id) {
        return jdbc.query(FIND_USER + " WHERE id = ?", ACCOUNT_MAPPER, id).stream().findFirst();
    }

    void insert(String username, String displayName, String passwordHash, String role) {
        jdbc.update("""
                INSERT INTO hlas.users (username, full_name, password_hash, role, must_change_password)
                VALUES (?, ?, ?, ?, true)
                """, username, displayName, passwordHash, role);
    }

    Optional<Account> updatePassword(Account account, String newHash) {
        return jdbc.query("""
                UPDATE hlas.users
                SET password_hash = ?, must_change_password = false,
                    updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
                WHERE id = ? AND password_hash = ? AND status = 'ACTIVE' AND updated_at = ?
                RETURNING id, password_hash, role, status, must_change_password, updated_at
                """, ACCOUNT_MAPPER, newHash, account.id(), account.passwordHash(),
                java.sql.Timestamp.from(account.updatedAt())).stream().findFirst();
    }

    boolean isEmptyForProvisioning() {
        jdbc.execute("LOCK TABLE hlas.users IN SHARE ROW EXCLUSIVE MODE");
        return Boolean.TRUE.equals(jdbc.queryForObject("SELECT NOT EXISTS (SELECT 1 FROM hlas.users)", Boolean.class));
    }

    record Account(UUID id, String passwordHash, String role, String status,
                   boolean mustChangePassword, Instant updatedAt) {
    }
}
