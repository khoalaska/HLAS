-- Lưu định danh tài khoản để truy vết người thực hiện.
CREATE TABLE hlas.users (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    username varchar(100) NOT NULL,
    password_hash text NOT NULL,
    full_name varchar(255) NOT NULL,
    role varchar(30) NOT NULL,
    status varchar(30) NOT NULL DEFAULT 'ACTIVE',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_users_username UNIQUE (username),
    CONSTRAINT ck_users_username CHECK (
        username <> '' AND username = lower(btrim(username))
    ),
    CONSTRAINT ck_users_password_hash CHECK (btrim(password_hash) <> ''),
    CONSTRAINT ck_users_full_name CHECK (btrim(full_name) <> ''),
    CONSTRAINT ck_users_role CHECK (role IN ('ADMIN', 'APPRAISAL_SPECIALIST')),
    CONSTRAINT ck_users_status CHECK (status IN ('ACTIVE', 'LOCKED', 'DISABLED')),
    CONSTRAINT ck_users_timestamps CHECK (updated_at >= created_at)
);
