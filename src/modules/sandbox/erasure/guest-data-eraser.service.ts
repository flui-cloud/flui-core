import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  GUEST_DATA,
  type GuestDataKey,
  type GuestDataRule,
} from './guest-data.register';

/**
 * Empties the platform's database of what it kept about a guest. Safe to run
 * again: a row already gone is the outcome asked for. One transaction, so a
 * failure leaves everything to be done rather than an unknown half.
 */
@Injectable()
export class GuestDataEraserService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  eraseApplications(applicationIds: string[]): Promise<number> {
    return this.erase('application', applicationIds);
  }

  async erasePerson(person: {
    id: string;
    email: string | null;
  }): Promise<number> {
    const byId = await this.erase('user', [person.id]);
    const byEmail = person.email
      ? await this.erase('email', [person.email])
      : 0;
    return byId + byEmail;
  }

  private async erase(by: GuestDataKey, values: string[]): Promise<number> {
    if (values.length === 0) return 0;
    return this.db.transaction(async (manager) => {
      let touched = 0;
      for (const rule of GUEST_DATA) {
        if (rule.by !== by) continue;
        const { children, own } = erasureOf(rule);
        for (const statement of children) {
          await manager.query(statement, [values]);
        }
        const [, count] = (await manager.query(own, [values])) as [
          unknown,
          number,
        ];
        touched += Number(count) || 0;
      }
      return touched;
    });
  }
}

/** The statements of one rule, the rows that point at its rows first. `$1` is a list of ids. */
export function erasureOf(rule: GuestDataRule): {
  children: string[];
  own: string;
} {
  const which = conditionOf(rule);
  const emptied = rule.blank?.map((c) => `"${c}" = NULL`).join(', ');
  return {
    children: (rule.children ?? []).map(
      (child) =>
        `DELETE FROM "${child.table}" WHERE "${child.column}"::text IN (SELECT "id"::text FROM "${rule.table}" WHERE ${which})`,
    ),
    own: emptied
      ? `UPDATE "${rule.table}" SET ${emptied} WHERE ${which}`
      : `DELETE FROM "${rule.table}" WHERE ${which}`,
  };
}

export function conditionOf(rule: GuestDataRule): string {
  if (rule.mentions) {
    return `EXISTS (SELECT 1 FROM unnest($1::text[]) AS item WHERE position('"' || lower(item) || '"' in lower("${rule.table}"."${rule.column}"::text)) > 0)`;
  }
  return rule.list
    ? `EXISTS (SELECT 1 FROM json_array_elements_text("${rule.table}"."${rule.column}") AS item WHERE item = ANY($1::text[]))`
    : `"${rule.column}"::text = ANY($1::text[])`;
}
