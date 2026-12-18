REVOKE ALL ON DATABASE gis_harness FROM PUBLIC;
GRANT CONNECT ON DATABASE gis_harness TO gis_points_reader;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA gis_postgis;
CREATE EXTENSION postgis WITH SCHEMA gis_postgis;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA gis_postgis FROM PUBLIC;
GRANT USAGE ON SCHEMA gis_postgis TO gis_points_reader;
GRANT EXECUTE ON FUNCTION
  gis_postgis.ST_DWithin(gis_postgis.geometry,gis_postgis.geometry,double precision),
  gis_postgis.ST_GeomFromWKB(bytea,integer), gis_postgis.ST_GeomFromWKB(bytea),
  gis_postgis.ST_SetSRID(gis_postgis.geometry,integer),
  gis_postgis.ST_Expand(gis_postgis.geometry,double precision),
  gis_postgis.geometry_overlaps(gis_postgis.geometry,gis_postgis.geometry),
  gis_postgis.ST_X(gis_postgis.geometry), gis_postgis.ST_Y(gis_postgis.geometry)
TO gis_points_reader;
CREATE SCHEMA gis_approved;
GRANT USAGE ON SCHEMA gis_approved TO gis_points_reader;
CREATE TABLE gis_approved.points_v1(feature_id bigint PRIMARY KEY, geom gis_postgis.geometry(Point,26918) NOT NULL);
CREATE INDEX ON gis_approved.points_v1 USING gist(geom);
COMMENT ON TABLE gis_approved.points_v1 IS 'wp3-3a';
GRANT SELECT (feature_id,geom) ON gis_approved.points_v1 TO gis_points_reader;
INSERT INTO gis_approved.points_v1 VALUES
(1, gis_postgis.ST_SetSRID(gis_postgis.ST_Point(500000,4500000),26918)),
(2, gis_postgis.ST_SetSRID(gis_postgis.ST_Point(500100,4500000),26918));
