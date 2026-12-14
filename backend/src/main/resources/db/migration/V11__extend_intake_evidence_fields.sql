-- Giữ lịch sử xác nhận và vùng chứng cứ cho các trường tiếp nhận mới.
ALTER TABLE hlas.case_extraction_reviews
    DROP CONSTRAINT case_extraction_reviews_field_key_check,
    ADD CONSTRAINT case_extraction_reviews_field_key_check CHECK (field_key IN (
        'SHEET_NUMBER', 'PARCEL_NUMBER', 'LAND_USER', 'LAND_TYPE', 'DECLARED_AREA_M2', 'COORDINATES',
        'APPLICANT_NAME', 'APPLICANT_ADDRESS', 'SHARED_USER', 'PARCELS_1997', 'PARCELS_2014',
        'PARCEL_ADDRESS', 'LAND_ORIGIN', 'FIRST_USE', 'LAND_HISTORY',
        'DWELLING', 'STRUCTURES', 'BUILDING_AREA_M2', 'FLOORS', 'PROPERTY_DETAILS'
    ));
