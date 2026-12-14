-- Lưu kết quả theo ranh, revision và bộ phiên bản nguồn đã phân tích.
CREATE TABLE hlas.case_spatial_runs (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    case_id uuid NOT NULL,
    case_input_id uuid NOT NULL,
    case_revision bigint NOT NULL CHECK (case_revision > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    FOREIGN KEY (case_input_id, case_id) REFERENCES hlas.case_inputs(id, case_id) ON DELETE RESTRICT
);
CREATE INDEX ix_case_spatial_runs_latest
    ON hlas.case_spatial_runs (case_id, case_input_id, created_at DESC, id DESC);
CREATE TRIGGER trg_case_spatial_runs_history BEFORE UPDATE OR DELETE OR TRUNCATE ON hlas.case_spatial_runs
    FOR EACH STATEMENT EXECUTE FUNCTION hlas.prevent_case_history_change();
