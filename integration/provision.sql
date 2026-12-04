-- Aprovisionamiento administrativo de lct_test. No contiene secretos.
-- Ejecutar como una cuenta administrativa de PostgreSQL, por ejemplo:
--   & 'C:\Program Files\PostgreSQL\18\bin\psql.exe' -U postgres -d postgres -f integration/provision.sql
-- El script solicita las contraseñas de los dos roles de prueba; no las imprime.
-- La base queda propiedad de la cuenta administrativa, no de los roles de prueba.
\set ON_ERROR_STOP on

SELECT 'CREATE ROLE lct_test_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lct_test_app')\gexec
SELECT 'CREATE ROLE lct_test_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lct_test_migrator')\gexec
ALTER ROLE lct_test_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE lct_test_migrator NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

SELECT 'CREATE DATABASE lct_test'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'lct_test')\gexec
REVOKE ALL ON DATABASE lct_test FROM PUBLIC;
GRANT CONNECT ON DATABASE lct_test TO lct_test_app, lct_test_migrator;

\connect lct_test
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO lct_test_app;
GRANT USAGE, CREATE ON SCHEMA public TO lct_test_migrator;

-- psql solicita la contraseña dos veces por rol y la almacena como SCRAM.
\password lct_test_app
\password lct_test_migrator
