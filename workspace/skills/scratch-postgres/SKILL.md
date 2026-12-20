---
name: scratch-postgres
description: >
  A throwaway PostgreSQL server runs locally in this workspace: user `postgres`, password
  `postgres`, on 127.0.0.1:5432. Use it whenever a task needs a database: running tests,
  migrations (Prisma, Drizzle, Knex, Alembic, Rails, …), seeding, a DATABASE_URL for a local
  run, or trying out SQL. Use it instead of asking the user for a database, starting Docker or
  installing Postgres. Only present where `pg_isready` answers; the skill checks that first.
---

# Scratch Postgres

Availability when this skill loaded: !`pg_isready -h 127.0.0.1 -p 5432 2>&1 || echo "NOT AVAILABLE"`

If that does not say `accepting connections` (or shows nothing and `pg_isready -h 127.0.0.1`
fails), this environment has no scratch server: don't install or start one, ask the user.

## Connecting

- `PGPASSWORD=postgres psql -h 127.0.0.1 -U postgres -d postgres`
- URL (Prisma, node-postgres, SQLAlchemy, …): `postgresql://postgres:postgres@localhost:5432/<db>`
- Unix socket, no password: `psql -h /home/ubuntu/pgdata -U postgres`. The socket is in the data
  directory, **not** `/var/run/postgresql`.

## Rules

- Create a database per project or purpose (`createdb -h 127.0.0.1 -U postgres <name>`, or
  `create database <name>;`) rather than working in `postgres`.
- It is disposable: the data directory is on the container layer, so every container start
  begins empty. Anything worth keeping (schema, seed data) belongs in the repo as migrations or
  scripts.
- These credentials are a local default only; never put them anywhere but local/test config.
