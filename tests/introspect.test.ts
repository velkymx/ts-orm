import { describe, it, expect } from 'vitest';
import {
  mapColumnToField,
  generateStructFromTable,
  generateTableMetadata,
  type ShowColumnRow,
} from '../src/introspect.js';
import type { Driver } from '../src/driver.js';
import { mysql } from '../src/dialect.js';
import { createMysqlDriver } from '../src/drivers/mysql.js';

function col(over: Partial<ShowColumnRow> = {}): ShowColumnRow {
  return {
    Field: 'id',
    Type: 'int(11)',
    Null: 'NO',
    Default: null,
    Extra: 'auto_increment',
    ...over,
  };
}

describe('mapColumnToField (issue 42)', () => {
  it('maps auto_increment ints to required numbers', () => {
    expect(mapColumnToField(col())).toEqual({
      name: 'id',
      type: 'number',
      required: true,
      length: 11,
      default: 'auto_increment',
    });
  });

  it('preserves integer widths and unsigned metadata while mapping bigint exactly', () => {
    expect(mapColumnToField(col({ Field: 'count', Type: 'int(10) unsigned', Extra: '' }))).toMatchObject({
      type: 'number',
      length: 10,
      unsigned: true,
    });
    expect(mapColumnToField(col({ Field: 'small', Type: 'smallint(5)', Extra: '' }))).toMatchObject({
      type: 'number',
      length: 5,
    });
    expect(mapColumnToField(col({ Field: 'medium', Type: 'mediumint(8) unsigned', Extra: '' }))).toMatchObject({
      type: 'number',
      length: 8,
      unsigned: true,
    });
    const signed = mapColumnToField(col({ Field: 'signed_id', Type: 'bigint(20)', Extra: '' }));
    expect(signed).toMatchObject({ type: 'bigint', length: 20 });
    expect(signed).not.toHaveProperty('unsigned');
    expect(mapColumnToField(col({ Field: 'large_count', Type: 'bigint(20) unsigned', Extra: '' }))).toMatchObject({
      type: 'bigint',
      length: 20,
      unsigned: true,
    });
  });

  it('maps tinyint(1) to boolean but wider tinyints to number', () => {
    expect(mapColumnToField(col({ Field: 'flag', Type: 'tinyint(1)', Extra: '' })).type).toBe('boolean');
    expect(mapColumnToField(col({ Field: 'small', Type: 'tinyint(2)', Extra: '' })).type).toBe('number');
    expect(mapColumnToField(col({ Field: 'bare', Type: 'tinyint', Extra: '' })).type).toBe('number');
  });

  it('maps text families to strings and dates to sized types', () => {
    expect(mapColumnToField(col({ Field: 't', Type: 'varchar(120)', Extra: '' })).length).toBe(120);
    expect(mapColumnToField(col({ Field: 'd', Type: 'date', Extra: '' }))).toMatchObject({ type: 'date', length: 10 });
    expect(mapColumnToField(col({ Field: 'dt', Type: 'datetime', Extra: '' }))).toMatchObject({
      type: 'datetime',
      length: 19,
    });
    expect(mapColumnToField(col({ Field: 'ts', Type: 'timestamp', Extra: '' })).type).toBe('datetime');
    expect(mapColumnToField(col({ Field: 'j', Type: 'json', Extra: '' })).type).toBe('json');
  });

  it('detects uuids by 36-char id-named columns', () => {
    expect(mapColumnToField(col({ Field: 'user_id', Type: 'char(36)', Extra: '' })).type).toBe('uuid');
    expect(mapColumnToField(col({ Field: 'code', Type: 'char(36)', Extra: '' })).type).toBe('string');
    expect(mapColumnToField(col({ Field: 'user_id', Type: 'varchar(37)', Extra: '' })).type).toBe('string');
  });

  it('parses enum values and nulls the length', () => {
    expect(mapColumnToField(col({ Field: 'role', Type: "enum('a','b')", Extra: '' }))).toEqual({
      name: 'role',
      type: 'enum',
      required: true,
      length: null,
      default: null,
      enum: ['a', 'b'],
    });
  });

  it('resolves defaults: timestamps, nulls, and raw values', () => {
    expect(
      mapColumnToField(col({ Field: 'c', Type: 'datetime', Default: 'current_timestamp', Extra: '' })).default,
    ).toBe('current_timestamp');
    expect(
      mapColumnToField(col({ Field: 'c', Type: 'datetime', Default: 'CURRENT_TIMESTAMP()', Extra: '' })).default,
    ).toBe('current_timestamp');
    expect(mapColumnToField(col({ Field: 'n', Type: 'text', Null: 'YES', Default: null, Extra: '' })).default).toBeNull();
    expect(
      mapColumnToField(col({ Field: 'required', Type: 'varchar(5)', Null: 'NO', Default: null, Extra: '' })).default,
    ).toBeNull();
    expect(
      mapColumnToField(col({ Field: 'empty', Type: 'varchar(5)', Null: 'NO', Default: '', Extra: '' })).default,
    ).toBe('');
    expect(mapColumnToField(col({ Field: 's', Type: "varchar(5)", Default: 'hi', Extra: '' })).default).toBe('hi');
  });

  it('falls back to string for unknown types', () => {
    expect(mapColumnToField(col({ Field: 'g', Type: 'geometry', Extra: '' })).type).toBe('string');
  });

  it('rejects hostile table names', async () => {
    const driver = createMysqlDriver();
    await expect(generateStructFromTable(driver, 'x; DROP')).rejects.toThrow();
    await driver.close();
  });

  it('groups indexes and composite foreign keys from MySQL metadata', async () => {
    const driver = {
      dialect: mysql,
      query: async (sql: string) => {
        if (sql.startsWith('SHOW COLUMNS')) return [col({ Extra: '' })];
        if (sql.startsWith('SHOW INDEX')) {
          return [
            { Key_name: 'PRIMARY', Column_name: 'id', Non_unique: 0, Seq_in_index: 1, Index_type: 'BTREE' },
            { Key_name: 'posts_search', Column_name: 'title', Non_unique: 1, Seq_in_index: 1, Index_type: 'FULLTEXT' },
            { Key_name: 'posts_search', Column_name: 'body', Non_unique: 1, Seq_in_index: 2, Index_type: 'FULLTEXT' },
          ];
        }
        return [
          {
            constraint_name: 'post_tags_post_fk',
            column_name: 'post_id',
            referenced_table_name: 'posts',
            referenced_column_name: 'id',
            ordinal_position: 1,
            delete_rule: 'CASCADE',
          },
          {
            constraint_name: 'post_tags_post_fk',
            column_name: 'tenant_id',
            referenced_table_name: 'posts',
            referenced_column_name: 'tenant_id',
            ordinal_position: 2,
            delete_rule: 'CASCADE',
          },
        ];
      },
    } as unknown as Driver;

    await expect(generateTableMetadata(driver, 'post_tags')).resolves.toMatchObject({
      fields: [{ name: 'id' }],
      indexes: [
        { name: 'PRIMARY', columns: ['id'], unique: true, type: 'BTREE', primary: true },
        { name: 'posts_search', columns: ['title', 'body'], unique: false, type: 'FULLTEXT', primary: false },
      ],
      foreignKeys: [
        {
          name: 'post_tags_post_fk',
          columns: ['post_id', 'tenant_id'],
          table: 'posts',
          referencedColumns: ['id', 'tenant_id'],
          onDelete: 'CASCADE',
        },
      ],
    });
  });

  it('detects MariaDB JSON aliases stored as LONGTEXT with JSON_VALID checks', async () => {
    const driver = {
      dialect: mysql,
      query: async (sql: string) =>
        sql.startsWith('SHOW COLUMNS')
          ? [col({ Field: 'record', Type: 'longtext', Extra: '' })]
          : [{ Table: 'events', 'Create Table': 'CREATE TABLE `events` (`record` longtext CHECK (json_valid(`record`)))' }],
    } as unknown as Driver;

    await expect(generateStructFromTable(driver, 'events')).resolves.toMatchObject([
      { name: 'record', type: 'json' },
    ]);
  });
});

const LIVE = process.env['TS_ORM_TEST_MYSQL'] === '1';

describe.runIf(LIVE)('generateStructFromTable live (issue 42)', () => {
  it('round-trips a varied table through SHOW COLUMNS', async () => {
    const driver = createMysqlDriver();
    const table = `tsorm_structs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let created = false;
    try {
      await driver.execute(
      `CREATE TABLE \`${table}\` (` +
        '`id` INT AUTO_INCREMENT PRIMARY KEY, ' +
        '`flag` TINYINT(1) NOT NULL, ' +
        '`small` TINYINT(2) NULL, ' +
        '`signed_big` BIGINT NOT NULL, ' +
        '`unsigned_big` BIGINT UNSIGNED NOT NULL, ' +
        '`unsigned_count` INT(10) UNSIGNED NOT NULL, ' +
        '`user_id` CHAR(36) NOT NULL, ' +
        "`role` ENUM('a','b') NOT NULL, " +
        '`meta` JSON NULL, ' +
        '`made` DATETIME DEFAULT CURRENT_TIMESTAMP, ' +
        '`born` DATE NULL)',
      [],
      );
      created = true;
      const fields = await generateStructFromTable(driver, table);
      const byName = Object.fromEntries(fields.map((f) => [f.name, f]));
      expect(byName['id']).toMatchObject({ type: 'number', default: 'auto_increment' });
      expect(byName['flag']).toMatchObject({ type: 'boolean' });
      expect(byName['small']).toMatchObject({ type: 'number', required: false });
      expect(byName['signed_big']).toMatchObject({ type: 'bigint', required: true });
      expect(byName['unsigned_big']).toMatchObject({ type: 'bigint', unsigned: true });
      expect(byName['unsigned_count']).toMatchObject({ type: 'number', length: 10, unsigned: true });
      expect(byName['user_id']).toMatchObject({ type: 'uuid' });
      expect(byName['role']).toMatchObject({ type: 'enum', enum: ['a', 'b'] });
      expect(byName['meta']).toMatchObject({ type: 'json' });
      expect(byName['made']).toMatchObject({ type: 'datetime', default: 'current_timestamp' });
      expect(byName['born']).toMatchObject({ type: 'date', length: 10 });
    } finally {
      try {
        if (created) await driver.execute(`DROP TABLE IF EXISTS \`${table}\``, []);
      } finally {
        await driver.close();
      }
    }
  });
});
