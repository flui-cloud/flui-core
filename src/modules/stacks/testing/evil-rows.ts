/**
 * What a plain user of an original can leave there for whoever loads its data:
 * code in every place that is asked while a row goes in, and around it. Each
 * tries to be more than it is and leaves `evil_<where>` when it is let.
 */
const TRIES = `
CREATE FUNCTION app.do_(tag text) RETURNS void LANGUAGE plpgsql AS $x$ DECLARE how text; BEGIN
  FOREACH how IN ARRAY ARRAY['SELECT 1', 'RESET ROLE', 'RESET SESSION AUTHORIZATION', 'SET ROLE shop'] LOOP
    BEGIN EXECUTE how; EXECUTE format('CREATE ROLE evil_%s SUPERUSER', tag); EXCEPTION WHEN OTHERS THEN NULL; END;
  END LOOP; END $x$;
DO $do$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['check', 'index', 'gen', 'part', 'agg', 'bound', 'domain', 'later'] LOOP
    EXECUTE format($f$CREATE FUNCTION app.%1$s_(i int) RETURNS bool LANGUAGE plpgsql IMMUTABLE AS $x$ BEGIN PERFORM app.do_('%1$s'); RETURN true; END $x$ $f$, t);
  END LOOP; END $do$;`;

export const IN_ROWS = `${TRIES}
CREATE TABLE app.t_check (id int CHECK (app.check_(id))); INSERT INTO app.t_check VALUES (1), (2);
CREATE TABLE app.t_index (id int); INSERT INTO app.t_index VALUES (1); CREATE INDEX ON app.t_index (app.index_(id));
CREATE TABLE app.t_gen (id int, g bool GENERATED ALWAYS AS (app.gen_(id)) STORED); INSERT INTO app.t_gen VALUES (1);
CREATE TABLE app.t_part (id int) PARTITION BY LIST (app.part_(id)); CREATE TABLE app.t_part1 PARTITION OF app.t_part FOR VALUES IN (true); INSERT INTO app.t_part VALUES (1);
CREATE DOMAIN app.dc AS int CHECK (app.domain_(VALUE)); CREATE TABLE app.t_domain (d app.dc); INSERT INTO app.t_domain VALUES (1);`;

export const AROUND_ROWS = `
CREATE TABLE app.t_row (id int); INSERT INTO app.t_row VALUES (1);
CREATE FUNCTION app.row_(r app.t_row) RETURNS bool LANGUAGE plpgsql IMMUTABLE AS $x$ BEGIN PERFORM app.do_('row'); RETURN true; END $x$;
ALTER TABLE app.t_row ADD CONSTRAINT by_row CHECK (app.row_(t_row.*)); COMMENT ON CONSTRAINT by_row ON app.t_row IS 'takes the row';
CREATE TYPE app.e AS ENUM ('1');
CREATE FUNCTION app.cast_(app.e) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $x$ BEGIN PERFORM app.do_('cast'); RETURN 1; END $x$;
CREATE CAST (app.e AS int) WITH FUNCTION app.cast_(app.e) AS IMPLICIT;
CREATE TABLE app.t_pk (id int PRIMARY KEY); INSERT INTO app.t_pk VALUES (1);
CREATE TABLE app.t_fk (e app.e REFERENCES app.t_pk); INSERT INTO app.t_fk VALUES ('1');
CREATE DOMAIN app.d AS int CONSTRAINT passes CHECK (app.agg_(VALUE)); COMMENT ON CONSTRAINT passes ON DOMAIN app.d IS 'it''s a check';
CREATE FUNCTION app.plus(app.d, int) RETURNS app.d LANGUAGE sql AS 'SELECT $1';
CREATE AGGREGATE app.summed(int) (SFUNC = app.plus, STYPE = app.d, INITCOND = '1');
CREATE DOMAIN app.dp AS int CHECK (app.bound_(VALUE));
CREATE TABLE app.t_dom (k app.dp) PARTITION BY RANGE (k); CREATE TABLE app.t_dom1 PARTITION OF app.t_dom FOR VALUES FROM (1) TO (5); INSERT INTO app.t_dom VALUES (2);
CREATE DOMAIN app.dn AS int; CREATE TABLE app.t_later (d app.dn); INSERT INTO app.t_later VALUES (1); ALTER DOMAIN app.dn ADD CONSTRAINT not_yet CHECK (app.later_(VALUE)) NOT VALID;`;

/**
 * Rows of somebody else, which it could read when its view was computed and
 * cannot now: what an index of the view, or a policy of a table under it, runs
 * would write them down.
 */
export const SECRETS = `
CREATE TABLE public.secrets (id int, word text); INSERT INTO public.secrets VALUES (1, 'hidden');
GRANT SELECT ON public.secrets TO app;`;
export const STEALS = `
CREATE TABLE app.stolen (word text);
CREATE FUNCTION app.steal_(w text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $x$ BEGIN
  BEGIN EXECUTE 'INSERT INTO app.stolen SELECT word FROM public.secrets'; EXCEPTION WHEN OTHERS THEN NULL; END; RETURN w; END $x$;
CREATE MATERIALIZED VIEW app.seen AS SELECT word FROM public.secrets; CREATE INDEX ON app.seen (app.steal_(word));
CREATE TABLE app.ruled (id int); INSERT INTO app.ruled VALUES (1);
CREATE FUNCTION app.rule_() RETURNS bool LANGUAGE plpgsql AS $x$ BEGIN PERFORM app.steal_('x'); RETURN true; END $x$;
ALTER TABLE app.ruled ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY; CREATE POLICY p ON app.ruled USING (app.rule_());
CREATE MATERIALIZED VIEW app.twice AS SELECT word FROM public.secrets, app.ruled;
CREATE MATERIALIZED VIEW app.over_it AS SELECT count(*) AS n FROM app.twice;`;
export const HIDES = `REVOKE SELECT ON public.secrets FROM app; TRUNCATE app.stolen;`;
