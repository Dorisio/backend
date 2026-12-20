import { Prisma, type PrismaClient } from '@prisma/client';

type Row = Record<string, any>;

/** In-memory delegate fixture, not a substitute for PostgreSQL isolation testing. */
export function auditDatabase(seed: Record<string, Row[]> = {}) {
  let tables: Record<string, Row[]> = structuredClone(seed);
  let sequence = 0;
  let failAudit = false;
  let queue = Promise.resolve();
  const client: Record<string, any> = {};
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (value === undefined) return true;
      if (key === 'AND')
        return (Array.isArray(value) ? value : [value]).every((part) => matches(row, part));
      if (key === 'OR') return value.some((part: Row) => matches(row, part));
      if (value instanceof Date) return Number(row[key]) === Number(value);
      if (value && typeof value === 'object') {
        if (!(key in row)) return matches(row, value); // compound unique key
        return Object.entries(value).every(([op, expected]: [string, any]) => {
          if (expected === undefined) return true;
          if (op === 'in') return expected.includes(row[key]);
          if (op === 'lt') return row[key] < expected;
          if (op === 'lte') return row[key] <= expected;
          if (op === 'gt') return row[key] > expected;
          if (op === 'gte') return row[key] >= expected;
          throw new Error(`Unsupported fixture filter: ${op}`);
        });
      }
      return row[key] === value;
    });
  const selected = (row: Row | undefined, select?: Row) =>
    row
      ? structuredClone(
          select ? Object.fromEntries(Object.entries(row).filter(([key]) => select[key])) : row
        )
      : null;
  for (const model of Prisma.dmmf.datamodel.models) {
    const name = model.name[0].toLowerCase() + model.name.slice(1);
    tables[name] ??= [];
    const delegate = {
      async findMany({ where, select, take, orderBy = [] }: Row = {}) {
        let rows = tables[name].filter((row) => matches(row, where));
        const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
        rows = [...rows].sort((left, right) => {
          for (const order of orders) {
            const [key, direction] = Object.entries(order)[0];
            const comparison = left[key] < right[key] ? -1 : left[key] > right[key] ? 1 : 0;
            if (comparison) return direction === 'desc' ? -comparison : comparison;
          }
          return 0;
        });
        return rows.slice(0, take).map((row) => selected(row, select));
      },
      async findUnique({ where, select }: Row) {
        return selected(
          tables[name].find((row) => matches(row, where)),
          select
        );
      },
      async findFirst(args: Row) {
        return (await delegate.findMany(args))[0] ?? null;
      },
      async create({ data, select }: Row) {
        if (name === 'auditLog' && failAudit) throw new Error('Audit store unavailable');
        const row = { id: `${name}-${++sequence}`, ...structuredClone(data) };
        if (name === 'auditLog') row.timestamp = new Date();
        tables[name].push(row);
        return selected(row, select);
      },
      async update({ where, data, select }: Row) {
        const row = tables[name].find((item) => matches(item, where));
        if (!row) throw new Error('Record not found');
        Object.assign(row, structuredClone(data));
        return selected(row, select);
      },
      async delete({ where, select }: Row) {
        const index = tables[name].findIndex((row) => matches(row, where));
        if (index < 0) throw new Error('Record not found');
        return selected(tables[name].splice(index, 1)[0], select);
      },
      async updateMany({ where, data }: Row) {
        const rows = tables[name].filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, structuredClone(data)));
        return { count: rows.length };
      },
      async deleteMany({ where }: Row) {
        const count = tables[name].filter((row) => matches(row, where)).length;
        tables[name] = tables[name].filter((row) => !matches(row, where));
        return { count };
      },
      async upsert({ where, create, update, select }: Row) {
        return (await delegate.findUnique({ where }))
          ? delegate.update({ where, data: update, select })
          : delegate.create({ data: create, select });
      },
    };
    client[name] = delegate;
  }
  client.$transaction = (work: (tx: any) => Promise<any>) => {
    const result = queue.then(async () => {
      const previous = structuredClone(tables);
      try {
        return await work(client);
      } catch (error) {
        tables = previous;
        throw error;
      }
    });
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
  return {
    client: client as PrismaClient,
    rows: (model: string) => structuredClone(tables[model]),
    failAudit: () => {
      failAudit = true;
    },
  };
}
