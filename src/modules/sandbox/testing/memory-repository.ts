import { randomUUID } from 'node:crypto';
import { FindOperator } from 'typeorm';

type Row = object;
type Where = Record<string, unknown>;

/** As jsonb `@>`: everything wanted is there, and there may be more. */
function holds(value: unknown, wanted: unknown): boolean {
  if (wanted === null || typeof wanted !== 'object') return value === wanted;
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(wanted).every(([key, part]) =>
    holds((value as Where)[key], part),
  );
}

function meets(value: unknown, wanted: unknown): boolean {
  if (!(wanted instanceof FindOperator)) return same(value, wanted);
  const operand = wanted.child ?? wanted.value;
  switch (wanted.type) {
    case 'not':
      return wanted.child
        ? !meets(value, wanted.child)
        : value != null && !same(value, operand);
    case 'isNull':
      return value == null;
    case 'in':
      return (operand as unknown[]).includes(value);
    case 'or':
      return (operand as unknown[]).some((o) => meets(value, o));
    case 'moreThan':
      return value != null && value > operand;
    case 'lessThan':
      return value != null && value < operand;
    case 'lessThanOrEqual':
      return value != null && value <= operand;
    case 'jsonContains':
      return holds(value, operand);
    default:
      throw new Error(`The memory repository does not know ${wanted.type}`);
  }
}

function same(a: unknown, b: unknown): boolean {
  return a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : (a ?? null) === (b ?? null);
}

/** Whether a row answers a TypeORM `where`, one object or several joined by OR. */
export function matches(row: Row, where?: Where | Where[]): boolean {
  if (!where) return true;
  const any = Array.isArray(where) ? where : [where];
  return any.some((one) =>
    Object.entries(one).every(([key, wanted]) =>
      meets((row as Where)[key], wanted),
    ),
  );
}

interface Query {
  where?: Where | Where[];
  order?: Record<string, 'ASC' | 'DESC'>;
  take?: number;
}

/** A repository over an array, for tests that follow rows across services. */
export class MemoryRepository<T extends Row> {
  constructor(
    readonly rows: T[] = [],
    private readonly now: () => Date = () => new Date(),
  ) {}

  create = (row: Partial<T>): T =>
    ({ id: randomUUID(), createdAt: this.now(), ...row }) as unknown as T;

  async save(row: T): Promise<T> {
    Object.assign(row, { updatedAt: this.now() });
    if (!this.rows.includes(row)) this.rows.push(row);
    return row;
  }

  async find(query: Query = {}): Promise<T[]> {
    const found = this.rows.filter((row) => matches(row, query.where));
    const [by, way] = Object.entries(query.order ?? {})[0] ?? [];
    if (by) {
      const key = (row: T) => Number((row as Where)[by]);
      found.sort((a, b) =>
        way === 'DESC' ? key(b) - key(a) : key(a) - key(b),
      );
    }
    return found.slice(0, query.take ?? found.length);
  }

  findOne = async (query: Query): Promise<T | null> =>
    (await this.find(query))[0] ?? null;

  count = async (query: Query = {}): Promise<number> =>
    (await this.find(query)).length;

  exists = async (query: Query): Promise<boolean> =>
    (await this.count(query)) > 0;

  async update(where: Where | string, set: Partial<T>) {
    // In one step, as a database does it: of two updates at once only one matches.
    const found = this.rows.filter((row) => matches(row, this.byId(where)));
    for (const row of found) Object.assign(row, set);
    return { affected: found.length };
  }

  async insert(row: Partial<T>): Promise<void> {
    await this.save(this.create(row));
  }

  async delete(where: Where | string) {
    const found = await this.find({ where: this.byId(where) });
    for (const row of found) this.rows.splice(this.rows.indexOf(row), 1);
    return { affected: found.length };
  }

  async upsert(row: T, keys: string[]) {
    const where = Object.fromEntries(keys.map((k) => [k, (row as Where)[k]]));
    const known = await this.findOne({ where });
    if (known) Object.assign(known, row);
    else this.rows.push(row);
  }

  private readonly byId = (where: Where | string): Where =>
    typeof where === 'string' ? { id: where } : where;
}
