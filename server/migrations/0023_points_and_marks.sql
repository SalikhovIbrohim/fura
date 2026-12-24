-- Points on the map and the marks of the drivers (docs/spec.md, section 21; docs/data-model.md, 5.1 and 5.3).
--
--   * points: the places the admin puts on the map (a border, a car park, the base), each with a radius. Common to the
--     company, tied to no trip.
--   * trip_marks: "I am here": the place and the time come from the phone, the driver types the odometer. The point is
--     found when the mark is made and stays with it, whatever the admin does with the point afterwards. The first mark
--     of a trip is its departure, the last its end.
--   * trips: the odometer of the departure is the driver's reading, and the owner agrees with it or sends it back.
--   * trucks.tank_liters: how much the tanks hold, so the app can ask about a mistyped amount of diesel.
--
-- What the database keeps here: a point is inside the world, its radius 1 to 200 km and its name its own in the
-- company; a mark names a trip of its very driver, has a place or says that it has none, and an odometer of zero or
-- more; a trip has one departure and one end; where and when a mark was made never changes, nothing is deleted.

CREATE TABLE points (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id),
  name       text NOT NULL CONSTRAINT points_name_check CHECK (btrim(name) <> ''),
  -- The country the driver is in at the point; on a border, the one he enters.
  country    text NOT NULL CONSTRAINT points_country_check CHECK (country IN ('uz', 'kz', 'ru', 'by', 'cn')),
  lat        numeric(8, 6) NOT NULL CONSTRAINT points_lat_check CHECK (lat BETWEEN -90 AND 90),
  lng        numeric(9, 6) NOT NULL CONSTRAINT points_lng_check CHECK (lng BETWEEN -180 AND 180),
  radius_km  integer NOT NULL DEFAULT 10 CONSTRAINT points_radius_check CHECK (radius_km BETWEEN 1 AND 200),
  is_base    boolean NOT NULL DEFAULT false,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by bigint,
  CONSTRAINT points_company_id_key UNIQUE (company_id, id),
  CONSTRAINT points_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id)
);
CREATE UNIQUE INDEX points_name_key ON points (company_id, lower(btrim(name)));

CREATE TRIGGER points_audit
  AFTER INSERT OR UPDATE OR DELETE ON points
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

CREATE TABLE trip_marks (
  -- Made by the client: a mark kept in the phone without a connection and sent twice is stored once.
  id          uuid PRIMARY KEY,
  company_id  bigint NOT NULL REFERENCES companies (id),
  trip_id     bigint NOT NULL,
  driver_id   bigint NOT NULL,
  kind        text NOT NULL CONSTRAINT trip_marks_kind_check CHECK (kind IN ('start', 'road', 'end')),
  lat         numeric(8, 6) CONSTRAINT trip_marks_lat_check CHECK (lat BETWEEN -90 AND 90),
  lng         numeric(9, 6) CONSTRAINT trip_marks_lng_check CHECK (lng BETWEEN -180 AND 180),
  accuracy_m  integer CONSTRAINT trip_marks_accuracy_check CHECK (accuracy_m >= 0),
  point_id    bigint,
  odometer_km integer NOT NULL CONSTRAINT trip_marks_odometer_check CHECK (odometer_km >= 0),
  -- When the phone made it, and when it reached the server.
  happened_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  created_by  bigint,
  CONSTRAINT trip_marks_company_id_key UNIQUE (company_id, id),
  CONSTRAINT trip_marks_trip_driver_fkey FOREIGN KEY (company_id, trip_id, driver_id) REFERENCES trips (company_id, id, driver_id),
  CONSTRAINT trip_marks_point_fkey FOREIGN KEY (company_id, point_id) REFERENCES points (company_id, id),
  CONSTRAINT trip_marks_created_by_fkey FOREIGN KEY (company_id, created_by) REFERENCES memberships (company_id, user_id),
  -- Both coordinates or neither; without a place there is no point either.
  CONSTRAINT trip_marks_place_check CHECK ((lat IS NULL) = (lng IS NULL) AND (lat IS NOT NULL OR (point_id IS NULL AND accuracy_m IS NULL))),
  CONSTRAINT trip_marks_road_place_check CHECK (kind <> 'road' OR lat IS NOT NULL)
);
CREATE INDEX trip_marks_trip_idx ON trip_marks (company_id, trip_id, odometer_km);
CREATE UNIQUE INDEX trip_marks_start_key ON trip_marks (trip_id) WHERE kind = 'start';
CREATE UNIQUE INDEX trip_marks_end_key ON trip_marks (trip_id) WHERE kind = 'end';

-- The odometer of the departure and of the end may be corrected; the last mark of the road becomes the end of the trip.
CREATE FUNCTION trip_marks_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'mark %: nothing is deleted', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trip_marks_immutable';
  END IF;
  IF to_jsonb(NEW) - 'kind' - 'odometer_km' IS DISTINCT FROM to_jsonb(OLD) - 'kind' - 'odometer_km'
     OR (NEW.kind <> OLD.kind AND NOT (OLD.kind = 'road' AND NEW.kind = 'end'))
     OR (NEW.odometer_km <> OLD.odometer_km AND OLD.kind = 'road') THEN
    RAISE EXCEPTION 'mark %: where and when it was made does not change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'trip_marks_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trip_marks_guard
  BEFORE UPDATE OR DELETE ON trip_marks
  FOR EACH ROW EXECUTE FUNCTION trip_marks_guard();

CREATE TRIGGER trip_marks_no_truncate
  BEFORE TRUNCATE ON trip_marks
  FOR EACH STATEMENT EXECUTE FUNCTION journal_no_truncate();

CREATE TRIGGER trip_marks_audit
  AFTER INSERT OR UPDATE OR DELETE ON trip_marks
  FOR EACH ROW EXECUTE FUNCTION audit_row('id');

-- The owner agreed with the odometer of the departure, or sent one of the two readings back to the driver.
ALTER TABLE trips
  ADD COLUMN start_odometer_ok_at timestamptz,
  ADD COLUMN start_odometer_ok_by bigint,
  ADD COLUMN odometer_rejected text CONSTRAINT trips_odometer_rejected_check CHECK (odometer_rejected IN ('start', 'end')),
  ADD CONSTRAINT trips_start_odometer_ok_by_fkey FOREIGN KEY (company_id, start_odometer_ok_by) REFERENCES memberships (company_id, user_id),
  ADD CONSTRAINT trips_start_odometer_ok_check CHECK (start_odometer_ok_by IS NULL OR start_odometer_ok_at IS NOT NULL);

ALTER TABLE trucks ADD COLUMN tank_liters integer CONSTRAINT trucks_tank_check CHECK (tank_liters BETWEEN 1 AND 5000);
