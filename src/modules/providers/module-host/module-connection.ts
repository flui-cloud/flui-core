import { Connection, Descriptor } from './contract.generated';

/** Values by the name Flui saves them under. */
export type SavedCredentials = Record<string, string | undefined>;

/** Fills in a module's form from what this installation already keeps. */
export function connectionFrom(
  { id, connection: form }: Pick<Descriptor, 'id' | 'connection'>,
  saved: SavedCredentials,
  settings: Record<string, string | undefined> = {},
): Connection {
  const connection = {
    id,
    secrets: {} as Record<string, string>,
    settings: {} as Record<string, string>,
  };
  for (const [key, value] of Object.entries(settings)) {
    if (value) connection.settings[key] = value;
  }
  for (const field of form.fields) {
    const value = saved[field.savedAs ?? field.key];
    if (!value) continue;
    (field.secret ? connection.secrets : connection.settings)[field.key] =
      value;
  }
  return connection;
}
