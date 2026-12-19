import { describe, it, expect } from 'vitest';
import { buildSelectWith, readWith } from '../src/crud.js';
import { defineStruct } from '../src/struct.js';
import { mysql } from '../src/dialect.js';
import { createSqliteDriver } from '../src/drivers/sqlite.js';

const User = defineStruct('users', {
  id: { type: 'number', required: true, default: 'auto_increment' },
  name: { type: 'string', required: true },
  status: { type: 'string' },
});

describe('buildSelectWith', () => {
  it('renders an INNER JOIN with qualified ON, dialect-quoted', () => {
    expect(
      buildSelectWith(
        mysql,
        User,
        [{ table: 'posts', on: ['users.id', 'posts.user_id'] }],
        {},
        {},
      ),
    ).toEqual({
      sql: 'SELECT * FROM `users` INNER JOIN `posts` ON `users`.`id` = `posts`.`user_id`',
      params: [],
    });
  });

  it('qualifies WHERE to the main table and binds values', () => {
    expect(
      buildSelectWith(
        mysql,
        User,
        [{ type: 'left', table: 'posts', on: ['users.id', 'posts.user_id'] }],
        { status: 'active' },
        {},
      ),
    ).toEqual({
      sql: 'SELECT * FROM `users` LEFT JOIN `posts` ON `users`.`id` = `posts`.`user_id` WHERE `users`.`status` = ?',
      params: ['active'],
    });
  });

  it('supports an explicit projection with aliases for duplicate join columns', () => {
    expect(
      buildSelectWith(
        mysql,
        User,
        [{ table: 'posts', on: ['users.id', 'posts.user_id'] }],
        {},
        {
          select: [
            { column: 'users.id', as: 'user_id' },
            { column: 'posts.id', as: 'post_id' },
            { column: 'users.name' },
          ],
        },
      ),
    ).toEqual({
      sql:
        'SELECT `users`.`id` AS `user_id`, `posts`.`id` AS `post_id`, `users`.`name` ' +
        'FROM `users` INNER JOIN `posts` ON `users`.`id` = `posts`.`user_id`',
      params: [],
    });
  });

  it('rejects unsafe projection columns and aliases', () => {
    expect(() =>
      buildSelectWith(mysql, User, [], {}, { select: [{ column: 'users.id; DROP TABLE users' }] }),
    ).toThrow(/identifier/i);
    expect(() => buildSelectWith(mysql, User, [], {}, { select: [{ column: 'users.id', as: 'id;DROP' }] })).toThrow(
      /identifier/i,
    );
    expect(() => buildSelectWith(mysql, User, [], {}, { select: [] })).toThrow(/select/i);
  });

  it('rejects a malformed join condition', () => {
    expect(() =>
      buildSelectWith(mysql, User, [{ table: 'posts', on: ['users.id', 'bad; DROP'] }], {}, {}),
    ).toThrow();
  });

  it('rejects an unsupported runtime join type', () => {
    const hostileJoin = {
      type: 'left JOIN users; DROP TABLE users; --',
      table: 'posts',
      on: ['users.id', 'posts.user_id'],
    } as unknown as Parameters<typeof buildSelectWith>[2][number];

    expect(() => buildSelectWith(mysql, User, [hostileJoin], {}, {})).toThrow(/join type/i);
  });

  it('rejects conditions on unknown columns naming the column and table', () => {
    expect(() =>
      buildSelectWith(
        mysql,
        User,
        [{ table: 'posts', on: ['users.id', 'posts.user_id'] }],
        { title: 'hello' },
        {},
      ),
    ).toThrow(/title.*users/);
  });
});

describe('readWith (SQLite integration)', () => {
  it('joins two real tables', async () => {
    const driver = createSqliteDriver({ filename: ':memory:' });
    await driver.execute('CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "name" TEXT, "status" TEXT)', []);
    await driver.execute('CREATE TABLE "posts" ("id" INTEGER PRIMARY KEY, "user_id" INTEGER, "title" TEXT)', []);
    await driver.execute('INSERT INTO "users" ("id", "name", "status") VALUES (?, ?, ?)', [1, 'bob', 'active']);
    await driver.execute('INSERT INTO "posts" ("id", "user_id", "title") VALUES (?, ?, ?)', [1, 1, 'hello']);

    const result = await readWith<{ name: string; title: string }>(
      driver,
      User,
      [{ table: 'posts', on: ['users.id', 'posts.user_id'] }],
      { status: 'active' },
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toHaveLength(1);
      expect(result.data[0]!.name).toBe('bob');
      expect(result.data[0]!.title).toBe('hello');
    }
    await driver.close();
  });

  it('returns both IDs through an explicit aliased projection', async () => {
    const driver = createSqliteDriver({ filename: ':memory:' });
    await driver.execute('CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "name" TEXT)', []);
    await driver.execute('CREATE TABLE "posts" ("id" INTEGER PRIMARY KEY, "user_id" INTEGER, "title" TEXT)', []);
    await driver.execute('INSERT INTO "users" ("id", "name") VALUES (?, ?)', [7, 'ada']);
    await driver.execute('INSERT INTO "posts" ("id", "user_id", "title") VALUES (?, ?, ?)', [41, 7, 'joins']);

    const result = await readWith<{ user_id: number; post_id: number; name: string; title: string }>(
      driver,
      User,
      [{ table: 'posts', on: ['users.id', 'posts.user_id'] }],
      {},
      {
        select: [
          { column: 'users.id', as: 'user_id' },
          { column: 'posts.id', as: 'post_id' },
          { column: 'users.name' },
          { column: 'posts.title' },
        ],
      },
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual([{ user_id: 7, post_id: 41, name: 'ada', title: 'joins' }]);
    }
    await driver.close();
  });
});
