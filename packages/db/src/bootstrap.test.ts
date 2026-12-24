import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { bootstrapDatabase, scramVerifier } from './bootstrap.ts';

const passwords = { migrator: 'm'.repeat(24), app: 'a'.repeat(24), worker: 'w'.repeat(24) };

/** Records every statement; `problems` is what the final check of the role model finds. */
function fakeAdmin(problems: string[] = []) {
  const statements: string[] = [];
  const client = {
    escapeIdentifier: (s: string) => `"${s}"`,
    escapeLiteral: (s: string) => `'${s}'`,
    query: (sql: string) => {
      statements.push(sql);
      const rows = sql.includes('AS problem') ? problems.map((problem) => ({ problem })) : [];
      return Promise.resolve({ rows, rowCount: rows.length });
    },
  };
  return { statements, client: client as unknown as pg.Client };
}

describe('bootstrapDatabase (ADR-0096)', () => {
  it('sends no password in a statement', async () => {
    const { statements, client } = fakeAdmin();
    await bootstrapDatabase(client, 'eventhub', passwords);
    expect(statements.at(-1)).toBe('COMMIT');
    expect(statements.filter((s) => s.includes('SCRAM-SHA-256$'))).toHaveLength(3);
    for (const p of Object.values(passwords)) expect(statements.join('\n')).not.toContain(p);
  });

  it('undoes everything when a role ends up with more power than it may have', async () => {
    const { statements, client } = fakeAdmin(['eventhub_app has a role attribute']);
    await expect(bootstrapDatabase(client, 'eventhub', passwords)).rejects.toThrow(
      'Bootstrap refused: eventhub_app has a role attribute',
    );
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements).not.toContain('COMMIT');
  });

  it('refuses a short password before touching the database', async () => {
    const { statements, client } = fakeAdmin();
    await expect(
      bootstrapDatabase(client, 'eventhub', { ...passwords, app: 'short' }),
    ).rejects.toThrow('at least 24');
    expect(statements).toEqual([]);
  });
});

describe('scramVerifier', () => {
  it('matches the SCRAM-SHA-256 example exchange of RFC 7677', () => {
    // The keys below are derived from the RFC's password, salt and iteration count.
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
    expect(scramVerifier('pencil', salt)).toBe(
      'SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=',
    );
  });

  it('uses a new salt each time, and refuses characters clients would normalize', () => {
    expect(scramVerifier('pencil')).not.toBe(scramVerifier('pencil'));
    expect(() => scramVerifier('péncil')).toThrow('printable ASCII');
  });
});
