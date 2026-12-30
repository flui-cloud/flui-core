/**
 * `init` and `definitions.initStep` of `schemas/application.v1beta1.json` of
 * `@flui-cloud/spec`, word for word. Goes, with `application-init.util.ts`,
 * when Flui moves to the release of the package that has them.
 */
export const applicationInitSchema = {
  $ref: '#/definitions/list',
  definitions: {
    list: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { $ref: '#/definitions/initStep' },
      description:
        'What prepares the data of a copy of a stack, in order: migrations, sample data, anonymization. Run in temporary instances, and once in a permanent copy made with real data, before its applications start: there `empty` steps run where the data they work on starts empty, and `restored` steps everywhere else. Everywhere else it is never run, and a deploy says so.',
    },
    initStep: {
      type: 'object',
      required: ['name', 'on'],
      additionalProperties: false,
      oneOf: [
        { required: ['run'] },
        { required: ['sql'] },
        { required: ['load'] },
      ],
      allOf: [
        {
          if: { required: ['load'] },
          then: { properties: { on: { items: { const: 'empty' } } } },
        },
        {
          if: {
            required: ['repeatable'],
            properties: { repeatable: { const: true } },
          },
          then: { required: ['verify'] },
        },
        {
          if: {
            required: ['anonymizes'],
            properties: { anonymizes: { const: true } },
          },
          then: {
            required: ['verify'],
            properties: {
              on: { items: { const: 'restored' } },
              required: { const: true },
            },
          },
        },
        {
          if: { required: ['run', 'verify'] },
          then: { properties: { verify: { required: ['service'] } } },
        },
      ],
      properties: {
        name: {
          type: 'string',
          maxLength: 40,
          pattern: '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$',
          description:
            'Lowercase letters, numbers and dashes. Used once in the list.',
        },
        run: {
          type: 'string',
          minLength: 1,
          maxLength: 4000,
          description:
            'A shell command, run in the image that is released, with the variables of the application. It reaches only the other parts of the copy: not the internet, nor what the stack shares.',
        },
        sql: {
          type: 'object',
          required: ['service', 'file'],
          additionalProperties: false,
          properties: {
            service: {
              type: 'string',
              minLength: 1,
              maxLength: 100,
              description:
                'The database it runs on: the name of a service in deploy.services, or of another component of the stack.',
            },
            file: {
              type: 'string',
              minLength: 1,
              maxLength: 500,
              pattern: String.raw`^(?!/)(?!.*(^|/)\.\.?(/|$))[^\\]+$`,
              description:
                'A file of the repository, from its root, as it is at the commit that is released.',
            },
          },
          description:
            'A file of SQL to run on a PostgreSQL or MariaDB database.',
        },
        load: {
          type: 'object',
          required: ['service', 'file'],
          additionalProperties: false,
          properties: {
            service: {
              type: 'string',
              minLength: 1,
              maxLength: 100,
              description:
                'The database it runs on: the name of a service in deploy.services, or of another component of the stack.',
            },
            file: {
              type: 'string',
              minLength: 1,
              maxLength: 500,
              pattern: String.raw`^(?!/)(?!.*(^|/)\.\.?(/|$))[^\\]+$`,
              description:
                'A file of the repository, from its root, as it is at the commit that is released.',
            },
          },
          description:
            'Sample data to load into an empty PostgreSQL or MariaDB database: a file of SQL, or an archive made by pg_dump. Either may be compressed with gzip.',
        },
        on: {
          type: 'array',
          minItems: 1,
          uniqueItems: true,
          items: { enum: ['empty', 'restored', 'update'] },
          description:
            'When it runs: `empty` on new data, before the application starts the first time; `restored` on a copy of real data; `update` before another version of the application starts.',
        },
        required: {
          type: 'boolean',
          default: true,
          description:
            'With false, a failure is noted and what comes next goes on.',
        },
        verify: {
          type: 'object',
          required: ['sql', 'expect'],
          additionalProperties: false,
          properties: {
            service: {
              type: 'string',
              minLength: 1,
              maxLength: 100,
              description:
                'The database it runs on: the name of a service in deploy.services, or of another component of the stack.',
            },
            sql: {
              type: 'string',
              minLength: 1,
              maxLength: 4000,
              description:
                'A query whose answer says whether the step did what it had to.',
            },
            expect: {
              type: 'string',
              maxLength: 1000,
              description: 'The answer it must give, as text.',
            },
          },
          description:
            'A check made after the step. The step has failed when the answer is another one. `service` is the one of the step when left out; a `run` step has to name it.',
        },
        anonymizes: {
          type: 'boolean',
          default: false,
          description:
            'True when what the step is for is to make the copied data anonymous. It runs only on `restored`, has to succeed and needs `verify`, whose `service` is the database it speaks for. Without such a step, a person has to accept that real data is used as it is. Flui knows only that the step was declared and that its check passed.',
        },
        onFailure: {
          enum: ['stop', 'keep'],
          default: 'stop',
          description:
            'What an update does with the version that is running when the step fails. `stop`: it is stopped before the step and stays so. `keep`: it runs during the step and after a failure, and whoever writes this vouches that it works with the data as the step may leave it.',
        },
        repeatable: {
          type: 'boolean',
          default: false,
          description:
            'True when running it again after a failure does no harm. It needs `verify`, which has to pass every time. Without it, Flui runs a step that failed again only when a person asks for it.',
        },
      },
    },
  },
};
