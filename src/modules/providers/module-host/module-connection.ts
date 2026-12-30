import { Connection, Descriptor } from './contract.generated';

/** Values by the name Flui saves them under. */
export type SavedCredentials = Record<string, string | undefined>;

/**
 * Whether the values are kept together under the module's own names, because
 * a required one has no place among the names Flui has always saved.
 */
export const savedTogether = ({ connection }: Pick<Descriptor, 'connection'>) =>
  connection.fields.some((field) => field.required && !field.savedAs);

/** The name a field goes by in this installation. */
export const savedName = (
  descriptor: Pick<Descriptor, 'connection'>,
  field: { key: string; savedAs?: string },
) => (savedTogether(descriptor) ? field.key : (field.savedAs ?? field.key));

/** Fills in a module's form from what this installation already keeps. */
export function connectionFrom(
  descriptor: Pick<Descriptor, 'id' | 'connection'>,
  saved: SavedCredentials,
  settings: Record<string, string | undefined> = {},
): Connection {
  const { id, connection: form } = descriptor;
  const connection = {
    id,
    secrets: {} as Record<string, string>,
    settings: {} as Record<string, string>,
  };
  for (const [key, value] of Object.entries(settings)) {
    if (value) connection.settings[key] = value;
  }
  for (const field of form.fields) {
    const value =
      saved[field.key] ?? (field.savedAs ? saved[field.savedAs] : undefined);
    if (!value) continue;
    (field.secret ? connection.secrets : connection.settings)[field.key] =
      value;
  }
  return connection;
}
