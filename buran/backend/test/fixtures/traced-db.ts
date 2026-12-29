import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Db } from '../../src/db/client';
import { DDL } from '../../src/db/ddl';
import { runMigrations } from '../../src/db/migrations';
import * as schema from '../../src/db/schema';

export function tracedDb(file: string, trace: string[]): Db {
  const sqlite = new Database(file, {
    verbose: (message?: unknown) => {
      trace.push(String(message));
    },
  });
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(DDL);
  runMigrations(sqlite);
  return drizzle(sqlite, { schema });
}

export function statementsWriting(
  trace: string[],
  table: string,
  verb: 'INSERT' | 'UPDATE' | 'DELETE',
): string[] {
  const pattern = new RegExp(`^${verb}( INTO)? "${table}"`, 'i');
  return trace.filter((statement) => pattern.test(statement.trim()));
}
