-- Giữ nguyên chứng cứ và lịch sử của hồ sơ đã lưu trữ.
ALTER TABLE hlas.appraisal_cases
    ADD COLUMN archived_at timestamptz,
    ADD COLUMN archived_by uuid REFERENCES hlas.users (id) ON DELETE RESTRICT,
    ADD COLUMN resume_step varchar(24),
    ADD COLUMN coordinate_draft text,
    ADD CONSTRAINT ck_appraisal_coordinate_draft CHECK (
        coordinate_draft IS NULL OR (char_length(coordinate_draft) <= 96000
            AND resume_step IS NOT NULL AND resume_step IN ('FIELD_REVIEW', 'COORDINATE_REVIEW'))
    ),
    ADD CONSTRAINT ck_appraisal_case_archive CHECK (
        (archived_at IS NULL AND archived_by IS NULL)
        OR (archived_at IS NOT NULL AND archived_by = owner_id AND archived_by IS NOT NULL)
    ),
    ADD CONSTRAINT ck_appraisal_case_resume_step CHECK (
        resume_step IN ('FIELD_REVIEW', 'COORDINATE_REVIEW', 'WORKSPACE')
    );

ALTER TABLE hlas.appraisal_case_events
    DROP CONSTRAINT appraisal_case_events_event_type_check,
    ADD CONSTRAINT appraisal_case_events_event_type_check CHECK (event_type IN (
        'CASE_CREATED', 'CASE_UPDATED', 'DOCUMENT_ADDED', 'DOCUMENT_REGION_ADDED', 'CASE_ARCHIVED'
    ));

CREATE INDEX ix_appraisal_active_owner_updates
    ON hlas.appraisal_cases (owner_id, updated_at DESC, id DESC)
    WHERE archived_at IS NULL;
