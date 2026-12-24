import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';

/**
 * SQLite DDL generated from the Drizzle table objects (no drizzle-kit needed at
 * runtime). Adds the §6.3 integrity rules drizzle-kit does not emit by itself:
 * a CHECK constraint per enum column, built from the `@nba/schema` enum arrays.
 */

const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;

function defaultSql(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'string') return lit(value);
  if (value === null) return 'NULL';
  throw new Error(`Unsupported column default ${String(value)}; use literal defaults only`);
}

function columnSql(col: SQLiteColumn, inlinePk: boolean): string {
  const parts = [q(col.name), col.getSQLType()];
  if (inlinePk && col.primary) parts.push('PRIMARY KEY');
  // SQLite lets non-INTEGER primary keys hold NULL unless told otherwise.
  if (col.notNull || col.primary) parts.push('NOT NULL');
  if (col.hasDefault && col.default !== undefined) parts.push(`DEFAULT ${defaultSql(col.default)}`);
  if (col.isUnique) parts.push('UNIQUE');
  const enumValues = col.enumValues as readonly string[] | undefined;
  if (enumValues && enumValues.length > 0) {
    parts.push(`CHECK (${q(col.name)} IN (${enumValues.map(lit).join(', ')}))`);
  }
  return parts.join(' ');
}

/** CREATE TABLE + CREATE INDEX statements for one table. */
export function tableDdl(table: SQLiteTable): string[] {
  const cfg = getTableConfig(table);
  const compositePk = cfg.primaryKeys[0];
  const lines: string[] = cfg.columns.map((c) => '  ' + columnSql(c, compositePk === undefined));

  if (compositePk) {
    lines.push(`  PRIMARY KEY (${compositePk.columns.map((c) => q(c.name)).join(', ')})`);
  }
  for (const uc of cfg.uniqueConstraints) {
    const ucName = uc.getName() ?? `${cfg.name}_${uc.columns.map((c) => c.name).join('_')}_unique`;
    lines.push(`  CONSTRAINT ${q(ucName)} UNIQUE (${uc.columns.map((c) => q(c.name)).join(', ')})`);
  }
  for (const fk of cfg.foreignKeys) {
    const { columns, foreignColumns } = fk.reference();
    const target = foreignColumns[0];
    if (!target) throw new Error(`FK without target on ${cfg.name}`);
    const targetTable = getTableConfig(target.table as SQLiteTable).name;
    let s = `  FOREIGN KEY (${columns.map((c) => q(c.name)).join(', ')}) REFERENCES ${q(targetTable)}(${foreignColumns
      .map((c) => q(c.name))
      .join(', ')})`;
    if (fk.onDelete) s += ` ON DELETE ${fk.onDelete.toUpperCase()}`;
    if (fk.onUpdate) s += ` ON UPDATE ${fk.onUpdate.toUpperCase()}`;
    lines.push(s);
  }

  const out = [`CREATE TABLE IF NOT EXISTS ${q(cfg.name)} (\n${lines.join(',\n')}\n);`];
  for (const idx of cfg.indexes) {
    const { name, columns, unique, where } = idx.config;
    if (where) throw new Error(`Partial index ${name} not supported by the DDL generator`);
    const cols = columns.map((c) => {
      if (!('name' in c)) throw new Error(`Expression index ${name} not supported by the DDL generator`);
      return q((c as SQLiteColumn).name);
    });
    out.push(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${q(name)} ON ${q(cfg.name)} (${cols.join(', ')});`);
  }
  return out;
}

/** Full schema DDL for a set of tables, in the given order. */
export function schemaDdl(tables: readonly SQLiteTable[]): string {
  return tables.flatMap(tableDdl).join('\n\n') + '\n';
}
