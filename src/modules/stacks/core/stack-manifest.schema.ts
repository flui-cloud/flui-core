/**
 * `schemas/stack.v1beta1.json` of `@flui-cloud/spec`, word for word. Goes, with
 * `problemsOf`, when Flui moves to the release of the package that has it.
 */
export const stackManifestSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://flui.cloud/schema/stack/v1beta1.json',
  title: 'Flui Stack Manifest (v1beta1)',
  description:
    "Applications that are created together, by reference: each one's own configuration stays in its flui.yaml or in the catalog. Values are never written here, only the names of the variables that need one.",
  type: 'object',
  required: ['kind', 'apiVersion', 'metadata', 'components'],
  additionalProperties: false,
  properties: {
    kind: {
      const: 'Stack',
    },
    apiVersion: {
      enum: ['flui.cloud/v1beta1'],
    },
    metadata: {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          pattern: String.raw`\S`,
          description: 'The name of the stack, once per project.',
        },
      },
    },
    components: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: {
        $ref: '#/definitions/component',
      },
    },
    sharedDependencies: {
      type: 'array',
      maxItems: 100,
      items: {
        $ref: '#/definitions/sharedDependency',
      },
      description:
        'What the stack uses and does not own. It is never created by the stack.',
    },
  },
  definitions: {
    name: {
      type: 'string',
      maxLength: 40,
      pattern: '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$',
      description:
        'Lowercase letters, numbers and dashes. Used once in the stack, by a component or by a shared dependency.',
    },
    component: {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      description:
        'One application, or one catalog install. Exactly one of repository, catalog and partOf says where it comes from.',
      properties: {
        name: {
          $ref: '#/definitions/name',
        },
        repository: {
          $ref: '#/definitions/repository',
        },
        catalog: {
          $ref: '#/definitions/catalog',
        },
        partOf: {
          $ref: '#/definitions/partOf',
        },
        exposure: {
          enum: ['public', 'internal'],
          description:
            'How the application is reached, when that was chosen for this installation. Left out, its flui.yaml or the catalog says.',
        },
        variables: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          items: {
            type: 'string',
            maxLength: 253,
            pattern: '^[A-Za-z_][A-Za-z0-9_.-]*$',
          },
          description:
            'Names of the variables that need a value of their own: one that neither the flui.yaml nor the catalog gives. Never the value.',
        },
      },
      oneOf: [
        {
          required: ['repository'],
        },
        {
          required: ['catalog'],
        },
        {
          required: ['partOf'],
          not: {
            anyOf: [
              {
                required: ['exposure'],
              },
              {
                required: ['variables'],
              },
            ],
          },
        },
      ],
    },
    repository: {
      type: 'object',
      required: ['url', 'branch'],
      additionalProperties: false,
      properties: {
        url: {
          type: 'string',
          pattern: String.raw`^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`,
          description: 'The GitHub repository, without credentials.',
          examples: ['https://github.com/acme/api'],
        },
        path: {
          type: 'string',
          default: 'flui.yaml',
          maxLength: 500,
          pattern: String.raw`^(?!.*(^|/)\.\.?/)([^/]+/)*flui\.ya?ml$`,
          description:
            'Where the flui.yaml of the application is in the repository.',
        },
        branch: {
          type: 'string',
          minLength: 1,
          maxLength: 255,
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 255,
          description:
            'The name the application is deployed with, when it is not the metadata.name of its flui.yaml.',
        },
      },
    },
    catalog: {
      type: 'object',
      required: ['slug'],
      additionalProperties: false,
      properties: {
        slug: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          pattern: '^[a-z0-9][a-z0-9-]*$',
        },
        version: {
          type: 'string',
          minLength: 1,
          maxLength: 50,
          description:
            'The version of the catalog entry. Left out, the one the catalog offers when the stack is imported.',
        },
        options: {
          type: 'object',
          minProperties: 1,
          maxProperties: 50,
          additionalProperties: {
            type: 'boolean',
          },
          description: 'The install options that are not at their default.',
        },
        authMode: {
          enum: ['native', 'oidc', 'proxy', 'none'],
          description:
            'How people sign in to the application, when it was chosen at install.',
        },
      },
    },
    partOf: {
      type: 'object',
      required: ['component', 'service'],
      additionalProperties: false,
      description:
        'A service another component brings with it: it is created by the flui.yaml of that component, and only named here.',
      properties: {
        component: {
          $ref: '#/definitions/name',
        },
        service: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description:
            'The name of the service in deploy.services of that flui.yaml.',
        },
      },
    },
    sharedDependency: {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      oneOf: [
        {
          required: ['application'],
        },
        {
          required: ['address'],
        },
      ],
      properties: {
        name: {
          $ref: '#/definitions/name',
        },
        application: {
          type: 'string',
          minLength: 1,
          maxLength: 255,
          description:
            'An application already on Flui, by name or by short name.',
        },
        address: {
          type: 'string',
          maxLength: 500,
          pattern:
            '^([a-z][a-z0-9+.-]{0,30}://)?[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9_./~-]*)?$',
          description:
            'A host or a URL outside Flui, without a user, a password or a query.',
        },
        onCopy: {
          enum: ['share', 'ask'],
          default: 'share',
          description:
            'What a copy of the stack does with it: use the same one, or ask what to use.',
        },
      },
    },
  },
};
