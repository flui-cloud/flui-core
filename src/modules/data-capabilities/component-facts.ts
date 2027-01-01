/**
 * Facts about an image that the catalog manifest cannot declare yet.
 */
export interface ComponentDataFacts {
  /** What a volume holds when the component declares no `engine`. */
  store?: 'sqlite' | 'files' | 'clickhouse' | 'debezium';
  /** The variables with the keys some of its data can only be read with. */
  dataKeys?: string[];
  /** A database it makes by itself, and the variable with the password of the role that owns it. */
  ownDatabase?: { name: string; role: string; passwordIn: string };
  /**
   * A file of its volume says where its database is, with the password. The
   * variables that win over it, each by the one of its own with the value. They
   * do not reach a command run in a login shell, which goes by the file.
   */
  connection?: { file: string; variables: Record<string, string> };
  /**
   * Its data says at which address it answers, and it sends people there. The
   * variable that wins over it, the settings in it that do, how one is written,
   * and whether what is there already has it.
   */
  address?: {
    variable: string;
    settings: string[];
    write: (setting: string, url: string) => string;
    isIn: (setting: string, text: string) => boolean;
  };
  /** What to know of a copy of its data, for whoever asks for it. */
  copied?: string;
}

/** PHP. A `//` inside an address is not one. */
const withoutComments = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[\s;{}])(?:\/\/|#).*$/gm, '$1');

/** Keyed by catalog slug, then `/component` for composed applications. */
export const COMPONENT_DATA_FACTS: Readonly<
  Record<string, ComponentDataFacts>
> = {
  'activepieces/app': { dataKeys: ['AP_ENCRYPTION_KEY'] },
  'airflow/api': { dataKeys: ['AIRFLOW_FERNET_SEED'] },
  clickhouse: { store: 'clickhouse' },
  'code-server': { store: 'files' },
  debezium: { store: 'debezium' },
  gitea: { store: 'sqlite' },
  'glitchtip/glitchtip': { store: 'files', dataKeys: ['SECRET_KEY'] },
  'harbor/core': { dataKeys: ['HARBOR_SECRET_KEY'] },
  'harbor/trivy': { store: 'files' },
  'jitsi/prosody': { store: 'files' },
  'litellm/litellm': { dataKeys: ['LITELLM_SALT_KEY'] },
  'matrix/synapse': { store: 'files' },
  'metabase/metabase': { dataKeys: ['MB_ENCRYPTION_SECRET_KEY'] },
  'nextcloud/app': {
    store: 'files',
    connection: {
      file: 'config/config.php',
      variables: {
        NC_dbhost: 'MYSQL_HOST',
        NC_dbname: 'MYSQL_DATABASE',
        NC_dbuser: 'MYSQL_USER',
        NC_dbpassword: 'MYSQL_PASSWORD',
      },
    },
  },
  ollama: { store: 'files' },
  'open-webui/litellm': { dataKeys: ['LITELLM_SALT_KEY'] },
  'open-webui/webui': { store: 'sqlite', dataKeys: ['WEBUI_SECRET_KEY'] },
  pocketbase: { store: 'sqlite' },
  'private-documents': { store: 'sqlite', dataKeys: ['DOCUMENTS_KEY'] },
  'twenty/server': { store: 'files', dataKeys: ['APP_SECRET'] },
  'umami/umami': { dataKeys: ['TWO_FACTOR_ENCRYPTION_KEY'] },
  'uptime-kuma': { store: 'sqlite' },
  vaultwarden: { store: 'sqlite' },
  'wordpress-composed/web': {
    store: 'files',
    address: {
      variable: 'WORDPRESS_CONFIG_EXTRA',
      settings: ['WP_HOME', 'WP_SITEURL'],
      write: (setting, url) => `define('${setting}', '${url}');`,
      isIn: (setting, text) =>
        new RegExp(String.raw`\bdefine\(\s*['"]${setting}['"]`, 'i').test(
          withoutComments(text),
        ),
    },
    copied: 'links written in its pages still lead to the original.',
  },
  'zitadel/zitadel': {
    dataKeys: ['ZITADEL_MASTERKEY'],
    ownDatabase: {
      name: 'zitadel',
      role: 'zitadel',
      passwordIn: 'ZITADEL_DATABASE_POSTGRES_USER_PASSWORD',
    },
  },
};

export function componentFactsKey(
  labels: Record<string, string> | null | undefined,
): string | null {
  const slug = labels?.['flui.cloud/catalog-app'];
  if (!slug) return null;
  const component = labels?.['flui.cloud/composed-component'];
  return component ? `${slug}/${component}` : slug;
}
