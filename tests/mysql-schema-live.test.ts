import { describe, expect, it } from 'vitest';
import { createMysqlDriver } from '../src/drivers/mysql.js';
import { generateTableMetadata } from '../src/introspect.js';
import { mysql } from '../src/dialect.js';
import { defineStruct } from '../src/struct.js';
import { buildCreateIndex, buildCreateTable, structColumns } from '../src/schema.js';

const LIVE = process.env['TS_ORM_TEST_MYSQL'] === '1';

describe.runIf(LIVE)('MySQL schema metadata integration', () => {
  it('generates schema, introspects keys, applies defaults, and round-trips JSON and BIGINT', async () => {
    const driver = createMysqlDriver();
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const parentTable = `tsorm_parent_${suffix}`;
    const itemTable = `tsorm_items_${suffix}`;
    const ledgerTable = `tsorm_ledger_${suffix}`;

    const Parent = defineStruct(parentTable, {
      id: { type: 'number', required: true, default: 'auto_increment' },
      name: { type: 'string', required: true, length: 80 },
    });
    const Item = defineStruct(itemTable, {
      id: { type: 'number', required: true, default: 'auto_increment' },
      parent_id: {
        type: 'number',
        required: true,
      },
      total: { type: 'bigint', required: true, default: '0', unsigned: true },
      title: { type: 'string', required: true, length: 100 },
      record: { type: 'json', required: true },
    });
    const Ledger = defineStruct(ledgerTable, {
      id: { type: 'bigint', required: true, length: 20, unsigned: true, default: 'auto_increment' },
      label: { type: 'string', required: true, length: 80 },
    });

    let parentCreated = false;
    let itemCreated = false;
    let ledgerCreated = false;
    try {
      await driver.execute(buildCreateTable(mysql, parentTable, structColumns(Parent)), []);
      parentCreated = true;
      const itemColumns = structColumns(Item);
      itemColumns['parent_id'] = {
        ...itemColumns['parent_id']!,
        references: { table: parentTable, column: 'id', onDelete: 'CASCADE' },
      };
      await driver.execute(buildCreateTable(mysql, itemTable, itemColumns), []);
      itemCreated = true;
      await driver.execute(buildCreateIndex(mysql, itemTable, ['title'], { type: 'FULLTEXT' }), []);
      await driver.execute(buildCreateTable(mysql, ledgerTable, structColumns(Ledger)), []);
      ledgerCreated = true;
      const ledgerInsert = await driver.execute(
        `INSERT INTO \`${ledgerTable}\` (label) VALUES (?)`,
        ['unsigned bigint identity'],
      );
      expect(Number(ledgerInsert.insertId)).toBe(1);
      const ledgerMetadata = await generateTableMetadata(driver, ledgerTable);
      expect(ledgerMetadata.fields).toContainEqual(
        expect.objectContaining({
          name: 'id',
          type: 'bigint',
          length: 20,
          unsigned: true,
          default: 'auto_increment',
        }),
      );

      const parent = await driver.execute(`INSERT INTO \`${parentTable}\` (name) VALUES (?)`, ['parent']);
      const parentId = Number(parent.insertId);
      const record = { kind: 'counter', values: [1, 2, 3] };
      await driver.execute(
        `INSERT INTO \`${itemTable}\` (parent_id, title, record) VALUES (?, ?, ?)`,
        [parentId, 'large counter', JSON.stringify(record)],
      );

      const rows = await driver.query<{ total: string; record: string }>(
        `SELECT total, record FROM \`${itemTable}\` WHERE parent_id = ?`,
        [parentId],
      );
      expect(rows).toEqual([{ total: '0', record: JSON.stringify(record) }]);

      const metadata = await generateTableMetadata(driver, itemTable);
      expect(metadata.fields).toContainEqual(
        expect.objectContaining({ name: 'total', type: 'bigint', unsigned: true, default: '0' }),
      );
      expect(metadata.fields).toContainEqual(expect.objectContaining({ name: 'record', type: 'json' }));
      expect(metadata.indexes).toContainEqual(
        expect.objectContaining({ columns: ['title'], type: 'FULLTEXT', unique: false }),
      );
      expect(metadata.foreignKeys).toContainEqual(
        expect.objectContaining({
          columns: ['parent_id'],
          table: parentTable,
          referencedColumns: ['id'],
          onDelete: 'CASCADE',
        }),
      );
    } finally {
      try {
        if (itemCreated) await driver.execute(`DROP TABLE IF EXISTS \`${itemTable}\``, []);
      } finally {
        try {
          if (ledgerCreated) await driver.execute(`DROP TABLE IF EXISTS \`${ledgerTable}\``, []);
        } finally {
          try {
            if (parentCreated) await driver.execute(`DROP TABLE IF EXISTS \`${parentTable}\``, []);
          } finally {
            await driver.close();
          }
        }
      }
    }
  });
});
