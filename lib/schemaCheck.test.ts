import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const mockQueryRaw = jest.fn();
jest.mock('./prisma', () => ({ prisma: { $queryRaw: (sql: TemplateStringsArray) => mockQueryRaw(sql.join('')) } }));

import { findMissingFromDatabase, parseSchema, TableShape } from './schemaCheck';

const root = path.join(__dirname, '..');
const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');

function sorted(tables: Map<string, TableShape>) {
    return Object.fromEntries([...tables].sort(([a], [b]) => a.localeCompare(b))
        .map(([t, s]) => [t, { columns: [...s.columns].sort(), indexes: [...s.indexes].sort() }]));
}

function shapeFromSql(sql: string): Map<string, TableShape> {
    const tables = new Map<string, TableShape>();
    for (const [, table, body] of sql.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)) {
        tables.set(table, { columns: [...body.matchAll(/^\s+"(\w+)"/gm)].map(m => m[1]), indexes: [] });
    }
    for (const [, index, table] of sql.matchAll(/CREATE (?:UNIQUE )?INDEX "(\w+)" ON "(\w+)"/g)) tables.get(table)!.indexes.push(index);
    return tables;
}

// Answers the two catalog queries as a database holding exactly these tables would.
function databaseHolding(tables: Map<string, TableShape>) {
    mockQueryRaw.mockImplementation(async (sql: string) => sql.includes('pg_indexes')
        ? [...tables.values()].flatMap(t => t.indexes.map(name => ({ name })))
        : [...tables].flatMap(([table, t]) => t.columns.map(column => ({ table, column }))));
}

describe('parseSchema (#316)', () => {
    it('expects exactly the tables, columns and indexes Prisma creates', () => {
        const sql = execFileSync(path.join(root, 'node_modules/.bin/prisma'),
            ['migrate', 'diff', '--from-empty', '--to-schema', 'prisma/schema.prisma', '--script'],
            { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const created = shapeFromSql(sql);
        expect(created.size).toBeGreaterThan(10);
        expect(sorted(parseSchema(schema))).toEqual(sorted(created));
    }, 60_000);

    it('follows mapped columns and ignores comments', () => {
        const parsed = parseSchema('model Thing {\n  id Int @id\n  ownerId String @map("owner_id") // @unique\n  // gone String\n\n  @@index([ownerId, id])\n  @@map("things")\n}\n');
        expect([...parsed]).toEqual([['things', { columns: ['id', 'owner_id'], indexes: ['things_owner_id_id_idx'] }]]);
    });
});

describe('findMissingFromDatabase (#316)', () => {
    it('finds nothing missing when the database matches', async () => {
        databaseHolding(parseSchema(schema));
        expect(await findMissingFromDatabase()).toEqual([]);
    });

    it('ignores extra tables the code no longer uses', async () => {
        databaseHolding(parseSchema(schema).set('collections', { columns: ['id'], indexes: ['collections_x_idx'] }));
        expect(await findMissingFromDatabase()).toEqual([]);
    });

    it('names a missing table once, and missing columns and indexes individually', async () => {
        const live = parseSchema(schema);
        live.delete('user_biometrics');
        live.get('users')!.columns = live.get('users')!.columns.filter(c => c !== 'lastSeenAt');
        live.get('sessions')!.indexes = live.get('sessions')!.indexes.filter(i => i !== 'sessions_userId_idx');
        databaseHolding(live);
        expect((await findMissingFromDatabase()).sort()).toEqual(['column users.lastSeenAt', 'index sessions_userId_idx', 'table user_biometrics']);
    });
});
