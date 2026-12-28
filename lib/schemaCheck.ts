import { readFile } from 'fs/promises';
import path from 'path';
import { prisma } from './prisma';

export interface TableShape { columns: string[]; indexes: string[] }

// The tables, columns and indexes `prisma db push` would create, using Prisma's default
// index names. Checked against Prisma's own SQL in schemaCheck.test.ts.
export function parseSchema(schema: string): Map<string, TableShape> {
    const source = schema.replace(/\/\/.*$/gm, '');
    const models = [...source.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)];
    const modelNames = new Set(models.map(m => m[1]));
    const tables = new Map<string, TableShape>();
    for (const [, name, body] of models) {
        const table = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? name;
        const columnOf = new Map<string, string>();
        const indexes: string[] = [];
        for (const [, field, type, attributes] of body.matchAll(/^[ \t]*(\w+)[ \t]+(\w+)(.*)$/gm)) {
            if (modelNames.has(type)) continue;
            const column = attributes.match(/(?<!@)@map\("([^"]+)"\)/)?.[1] ?? field;
            columnOf.set(field, column);
            if (/(?<!@)@unique\b/.test(attributes)) indexes.push(`${table}_${column}_key`);
        }
        for (const [, kind, fields] of body.matchAll(/@@(index|unique)\(\[([^\]]+)\]/g)) {
            const columns = fields.split(',').map(f => columnOf.get(f.trim()) ?? f.trim());
            indexes.push(`${table}_${columns.join('_')}_${kind === 'unique' ? 'key' : 'idx'}`);
        }
        tables.set(table, { columns: [...columnOf.values()], indexes });
    }
    return tables;
}

export async function findMissingFromDatabase(): Promise<string[]> {
    const expected = parseSchema(await readFile(path.join(process.cwd(), 'prisma/schema.prisma'), 'utf8'));
    // information_schema only lists what this login may use, so a table it has no access to counts as missing.
    const [columnRows, indexRows] = await Promise.all([
        prisma.$queryRaw<{ table: string; column: string }[]>`
            SELECT table_name::text AS "table", column_name::text AS "column"
            FROM information_schema.columns WHERE table_schema = current_schema()`,
        prisma.$queryRaw<{ name: string }[]>`
            SELECT indexname::text AS name FROM pg_indexes WHERE schemaname = current_schema()`,
    ]);
    const tables = new Set(columnRows.map(r => r.table));
    const columns = new Set(columnRows.map(r => `${r.table}.${r.column}`));
    const indexes = new Set(indexRows.map(r => r.name));
    return [...expected].flatMap(([table, shape]) => {
        if (!tables.has(table)) return [`table ${table}`];
        return [
            ...shape.columns.filter(c => !columns.has(`${table}.${c}`)).map(c => `column ${table}.${c}`),
            ...shape.indexes.filter(i => !indexes.has(i)).map(i => `index ${i}`),
        ];
    });
}
