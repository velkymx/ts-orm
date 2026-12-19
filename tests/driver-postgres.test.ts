import { describe, it, expect } from 'vitest';
import { createPostgresDriver, loadPgPeer, preservePostgresJsonText } from '../src/drivers/postgres.js';
import { postgres } from '../src/dialect.js';

describe('postgres driver', () => {
  it('keeps JSON and JSONB results as text while retaining other parsers', () => {
    const types = preservePostgresJsonText(loadPgPeer().types);
    const json = '{"kind":"created"}';

    expect(types.getTypeParser(114, 'text')(json)).toBe(json);
    expect(types.getTypeParser(3802, 'text')(json)).toBe(json);
    expect(types.getTypeParser(23, 'text')('42')).toBe(42);
  });

  it('exposes the postgres dialect and the driver methods', () => {
    const driver = createPostgresDriver();
    expect(driver.dialect).toBe(postgres);
    expect(typeof driver.query).toBe('function');
    expect(typeof driver.execute).toBe('function');
    expect(typeof driver.close).toBe('function');
  });

  it('closes cleanly when no pool has been opened', async () => {
    const driver = createPostgresDriver();
    await expect(driver.close()).resolves.toBeUndefined();
  });
});
