/**
 * Schema introspection (MySQL). Reads a live table through the shared
 * driver and maps each column to a struct field, matching the legacy
 * mapping shape with two fixes: tinyint maps to boolean only for
 * tinyint(1), and BIGINT maps to exact string-backed bigint. Unsigned
 * integer metadata and display widths are retained in the field output.
 * Output rows carry their column name; fold them into `defineStruct`
 * (dropping null lengths) to declare the model.
 */

import type { BindValue, Driver } from './driver.js';
import { safeIdentifier } from './identifiers.js';
import type { FieldType } from './struct.js';

/** One row of MySQL SHOW COLUMNS, as returned by the driver. */
export interface ShowColumnRow {
  readonly Field: string;
  readonly Type: string;
  readonly Null: string;
  readonly Default: unknown;
  readonly Extra: string;
}

/** One mapped column: its name plus the struct field definition. */
export interface IntrospectedField {
  readonly name: string;
  readonly type: FieldType;
  readonly required: boolean;
  readonly length: number | null;
  readonly default: string | null;
  /** Present for unsigned MySQL integer columns; omitted for signed columns. */
  readonly unsigned?: true;
  readonly enum?: readonly string[];
}

/** One index returned by MySQL table metadata introspection. */
export interface IntrospectedIndex {
  readonly name: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly primary: boolean;
  readonly type: string;
}

/** One possibly composite foreign key returned by MySQL metadata. */
export interface IntrospectedForeignKey {
  readonly name: string;
  readonly columns: readonly string[];
  readonly table: string;
  readonly referencedColumns: readonly string[];
  readonly onDelete: string;
}

/** Column and relational metadata for one MySQL table. */
export interface IntrospectedTable {
  readonly fields: readonly IntrospectedField[];
  readonly indexes: readonly IntrospectedIndex[];
  readonly foreignKeys: readonly IntrospectedForeignKey[];
}

interface ShowIndexRow {
  readonly Key_name: string;
  readonly Column_name: string;
  readonly Non_unique: number | string;
  readonly Seq_in_index: number | string;
  readonly Index_type: string;
}

interface ForeignKeyRow {
  readonly constraint_name: string;
  readonly column_name: string;
  readonly referenced_table_name: string;
  readonly referenced_column_name: string;
  readonly ordinal_position: number | string;
  readonly delete_rule: string;
}

interface CreateTableRow {
  readonly [name: string]: unknown;
}

const TYPE_MAP: Record<string, FieldType> = {
  smallint: 'number',
  mediumint: 'number',
  int: 'number',
  bigint: 'bigint',
  varchar: 'string',
  char: 'string',
  text: 'string',
  date: 'date',
  datetime: 'datetime',
  // TIMESTAMP shares the datetime cast, which reads UTC. Only correct under
  // a UTC session; the engine converts TIMESTAMP across session time zones.
  timestamp: 'datetime',
  enum: 'enum',
  json: 'json',
};

/** First parenthesized group of a column type, or undefined when bare. */
function typeArg(rawType: string): string | undefined {
  const open = rawType.indexOf('(');
  if (open === -1) {
    return undefined;
  }
  const close = rawType.indexOf(')', open + 1);
  return close === -1 ? undefined : rawType.slice(open + 1, close);
}

/**
 * Enum values honoring quoted commas, falling back to comma split. Scans the
 * string in one linear pass rather than a regex, so a crafted column type
 * cannot force quadratic backtracking.
 */
function enumValues(rawType: string): readonly string[] {
  const values: string[] = [];
  let i = 0;
  while (i < rawType.length) {
    if (rawType.charAt(i) !== "'") {
      i += 1;
      continue;
    }
    i += 1;
    let value = '';
    let closed = false;
    while (i < rawType.length) {
      const ch = rawType.charAt(i);
      if (ch === '\\' && i + 1 < rawType.length) {
        value += ch + rawType.charAt(i + 1);
        i += 2;
        continue;
      }
      if (ch === "'") {
        closed = true;
        i += 1;
        break;
      }
      value += ch;
      i += 1;
    }
    if (closed) {
      values.push(value);
    }
  }
  if (values.length > 0) {
    return values;
  }
  const arg = typeArg(rawType) ?? '';
  return arg.length > 0 ? arg.split(',') : [];
}

/** Preserve an explicit empty-string default; absent database defaults stay null. */
function resolveDefault(row: ShowColumnRow, auto: boolean): string | null {
  if (auto) {
    return 'auto_increment';
  }
  const current = row.Default;
  if (typeof current === 'string') {
    const timestamp = /^current_timestamp(?:\((\d*)\))?$/i.exec(current);
    if (timestamp && (timestamp[1] === undefined || timestamp[1] === '' || Number(timestamp[1]) <= 6)) {
      return timestamp[1] === undefined || timestamp[1] === ''
        ? 'current_timestamp'
        : `current_timestamp(${Number(timestamp[1])})`;
    }
    return current;
  }
  if (current === null || current === undefined) {
    return null;
  }
  return String(current);
}

/** MariaDB exposes its JSON alias as LONGTEXT with a JSON_VALID check. */
function jsonColumnsFromCreateTable(ddl: string): Set<string> {
  const columns = new Set<string>();
  const checks = /json_valid\s*\(\s*(?:`((?:``|[^`])+)`|([A-Za-z_$][\w$]*))\s*\)/gi;
  for (const match of ddl.matchAll(checks)) {
    columns.add((match[1] ?? match[2] ?? '').replace(/``/g, '`'));
  }
  return columns;
}

/** Map columns, consulting table DDL only for engines that hide JSON aliases. */
async function mapColumnRows(
  driver: Driver,
  safeTable: string,
  rows: readonly ShowColumnRow[],
): Promise<IntrospectedField[]> {
  const hasTextAlias = rows.some((row) => /^(?:tiny|medium|long)?text(?:\s|$)/i.test(row.Type));
  if (!hasTextAlias) {
    return rows.map(mapColumnToField);
  }

  const createRows = await driver.query<CreateTableRow>(`SHOW CREATE TABLE ${safeTable}`, [] as BindValue[]);
  const ddl =
    createRows
      .flatMap((row) => Object.values(row))
      .find((value) => typeof value === 'string' && /CREATE TABLE/i.test(value)) ??
    '';
  const jsonColumns = jsonColumnsFromCreateTable(String(ddl));
  return rows.map((row) =>
    jsonColumns.has(row.Field) ? mapColumnToField({ ...row, Type: 'json' }) : mapColumnToField(row),
  );
}

/**
 * Map one SHOW COLUMNS row to a struct field. Pure and engine free,
 * so the full matrix is unit testable without a database.
 */
export function mapColumnToField(row: ShowColumnRow): IntrospectedField {
  const name = String(row.Field);
  const rawType = String(row.Type).toLowerCase();
  const baseType = rawType.split('(')[0] as string;
  const width = Number.parseInt(typeArg(rawType) ?? '', 10);
  const auto = String(row.Extra ?? '').includes('auto_increment');

  // Only tinyint(1) is a boolean alias; wider widths hold small numbers.
  const type: FieldType =
    baseType === 'tinyint'
      ? width === 1
        ? 'boolean'
        : 'number'
      : (baseType === 'char' || baseType === 'varchar') &&
          width === 36 &&
          name.toLowerCase().includes('id')
        ? 'uuid'
        : (TYPE_MAP[baseType] ?? 'string');

  const length = type === 'enum' ? null : type === 'date' ? 10 : type === 'datetime' ? 19 : width || null;

  return {
    name,
    type,
    required: row.Null === 'NO',
    length,
    default: resolveDefault(row, auto),
    ...(/(?:^|\s)unsigned(?:\s|$)/.test(rawType) ? { unsigned: true as const } : {}),
    ...(type === 'enum' ? { enum: enumValues(rawType) } : {}),
  };
}

/**
 * Introspect a table into struct fields. Runs SHOW COLUMNS over the
 * given driver (shared pool, never a private one) with the table name
 * validated as an identifier. MySQL only; other engines fail at the
 * engine when they meet SHOW COLUMNS.
 */
export async function generateStructFromTable(driver: Driver, table: string): Promise<IntrospectedField[]> {
  const safe = safeIdentifier(table, driver.dialect, 'table name');
  const rows = await driver.query<ShowColumnRow>(`SHOW COLUMNS FROM ${safe}`, [] as BindValue[]);
  return mapColumnRows(driver, safe, rows);
}

/** Read columns, grouped indexes, and grouped foreign keys for a MySQL table. */
export async function generateTableMetadata(driver: Driver, table: string): Promise<IntrospectedTable> {
  const safe = safeIdentifier(table, driver.dialect, 'table name');
  const [columnRows, indexRows, foreignRows] = await Promise.all([
    driver.query<ShowColumnRow>(`SHOW COLUMNS FROM ${safe}`, [] as BindValue[]),
    driver.query<ShowIndexRow>(`SHOW INDEX FROM ${safe}`, [] as BindValue[]),
    driver.query<ForeignKeyRow>(
      'SELECT k.CONSTRAINT_NAME AS constraint_name, k.COLUMN_NAME AS column_name, ' +
        'k.REFERENCED_TABLE_NAME AS referenced_table_name, ' +
        'k.REFERENCED_COLUMN_NAME AS referenced_column_name, k.ORDINAL_POSITION AS ordinal_position, ' +
        'r.DELETE_RULE AS delete_rule FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE AS k ' +
        'JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS AS r ' +
        'ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME ' +
        'AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME ' +
        'WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? ' +
        'AND k.REFERENCED_TABLE_NAME IS NOT NULL ' +
        'ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION',
      [table],
    ),
  ]);

  const indexes = new Map<string, { unique: boolean; primary: boolean; type: string; parts: { seq: number; name: string }[] }>();
  for (const row of indexRows) {
    const entry = indexes.get(row.Key_name) ?? {
      unique: Number(row.Non_unique) === 0,
      primary: row.Key_name === 'PRIMARY',
      type: row.Index_type,
      parts: [],
    };
    entry.parts.push({ seq: Number(row.Seq_in_index), name: row.Column_name });
    indexes.set(row.Key_name, entry);
  }

  const foreignKeys = new Map<
    string,
    { table: string; onDelete: string; parts: { seq: number; column: string; referenced: string }[] }
  >();
  for (const row of foreignRows) {
    const entry = foreignKeys.get(row.constraint_name) ?? {
      table: row.referenced_table_name,
      onDelete: row.delete_rule,
      parts: [],
    };
    entry.parts.push({
      seq: Number(row.ordinal_position),
      column: row.column_name,
      referenced: row.referenced_column_name,
    });
    foreignKeys.set(row.constraint_name, entry);
  }

  return {
    fields: await mapColumnRows(driver, safe, columnRows),
    indexes: [...indexes].map(([name, entry]) => ({
      name,
      unique: entry.unique,
      primary: entry.primary,
      type: entry.type,
      columns: entry.parts.sort((a, b) => a.seq - b.seq).map((part) => part.name),
    })),
    foreignKeys: [...foreignKeys].map(([name, entry]) => {
      const parts = entry.parts.sort((a, b) => a.seq - b.seq);
      return {
        name,
        columns: parts.map((part) => part.column),
        table: entry.table,
        referencedColumns: parts.map((part) => part.referenced),
        onDelete: entry.onDelete,
      };
    }),
  };
}
