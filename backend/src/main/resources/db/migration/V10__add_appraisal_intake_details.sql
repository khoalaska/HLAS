-- Lưu thông tin tiếp nhận bổ sung cùng hồ sơ và revision hiện có.
ALTER TABLE hlas.appraisal_cases
    ADD COLUMN intake_details jsonb,
    ADD CONSTRAINT appraisal_case_intake_details_object
        CHECK (intake_details IS NULL OR jsonb_typeof(intake_details) = 'object');
