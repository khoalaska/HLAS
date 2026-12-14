\set ON_ERROR_STOP on
DO $$
BEGIN
    IF current_database() NOT IN ('hlas_cadastral_survey', 'hlas_cadastral_survey_test') THEN
        RAISE EXCEPTION 'Wrong vector database';
    END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
CREATE SCHEMA IF NOT EXISTS cadastral_vector;
CREATE TABLE IF NOT EXISTS cadastral_vector.items (
    year integer NOT NULL CHECK (year IN (1997, 2014)),
    map_id text NOT NULL CHECK (map_id ~ '^[0-9a-z-]{1,64}$'),
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('PARCEL', 'ROAD', 'WATER', 'ADMIN')),
    state text NOT NULL CHECK (state IN ('CORROBORATED', 'CANDIDATE', 'NOT_DIGITIZED')),
    payload jsonb NOT NULL,
    geometry public.geometry(Geometry, 0),
    PRIMARY KEY (year, map_id, id),
    CHECK ((state = 'NOT_DIGITIZED') = (geometry IS NULL)),
    CHECK (geometry IS NULL OR (NOT public.ST_IsEmpty(geometry) AND public.ST_IsValid(geometry))),
    CHECK (geometry IS NULL OR kind <> 'PARCEL'
        OR (public.GeometryType(geometry) IN ('POLYGON', 'MULTIPOLYGON') AND public.ST_Area(geometry) > 0))
);
-- Mở rộng phân loại trong kho dẫn xuất độc lập.
ALTER TABLE cadastral_vector.items DROP CONSTRAINT IF EXISTS items_kind_check;
ALTER TABLE cadastral_vector.items ADD CONSTRAINT items_kind_check CHECK
    (kind IN ('PARCEL', 'ROAD', 'WATER', 'ADMIN', 'BUILDING', 'SHEET_FRAME', 'MARK', 'LABEL', 'OTHER'));
CREATE TABLE IF NOT EXISTS cadastral_vector.maps (
    year integer NOT NULL CHECK (year IN (1997, 2014)),
    map_id text NOT NULL CHECK (map_id ~ '^[0-9a-z-]{1,64}$'),
    payload jsonb NOT NULL,
    PRIMARY KEY (year, map_id)
);
CREATE INDEX IF NOT EXISTS cadastral_vector_viewport ON cadastral_vector.items USING gist (geometry)
    WHERE geometry IS NOT NULL;
