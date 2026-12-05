/**
 * PostgreSQL connection pool.
 * The pool is created once and shared across the whole application.
 * All connection settings come from environment variables (PGHOST, PGPORT, etc.)
 * which the pg library reads automatically when Pool is constructed with no args.
 */
import { Pool } from 'pg';

export const pool = new Pool();
