import { operationKeyOf, shownParameters } from './command.core';

const shown = (body: unknown) =>
  Object.fromEntries(shownParameters({ body }).map((p) => [p.name, p.value]));

describe('what a person reads of a call before answering', () => {
  it('names the image and the branch, and hides the rest of the source', () => {
    expect(
      shown({
        sourceConfig: {
          type: 'docker_image',
          imageRef: 'ghcr.io/acme/shop:1.4',
          valuesYaml: 'adminPassword: hunter2',
        },
      }),
    ).toEqual({
      'sourceConfig.imageRef': 'ghcr.io/acme/shop:1.4',
      sourceConfig: 'type, imageRef, valuesYaml (values hidden)',
    });
  });

  it.each([
    ['startCommand', 'run --token hunter2'],
    ['command', ['run', '--token', 'hunter2']],
    ['args', ['--password=hunter2']],
    ['labels', { note: 'hunter2' }],
    ['metadata', { note: 'hunter2' }],
    ['adminPassword', 'hunter2'],
  ])('never shows what %s holds', (field, value) => {
    expect(JSON.stringify(shown({ [field]: value }))).not.toContain('hunter2');
  });

  it('shows where an address points and nothing that could open it', () => {
    expect(
      shown({
        repo: 'https://ann:hunter2@git.example.com/acme/shop?key=hunter2',
        db: 'postgres://ann:hunter2@db.example.com:5432/shop',
        site: 'https://example.com',
        odd: 'see http://[hunter2',
      }),
    ).toEqual({
      repo: 'https://git.example.com/…',
      db: 'postgres://db.example.com:5432/…',
      site: 'https://example.com',
      odd: 'an address, not shown',
    });
  });
});

it('keeps a long operation key whole, so that it is refused and not ignored', () => {
  expect(operationKeyOf({ 'idempotency-key': 'k'.repeat(300) })).toHaveLength(
    300,
  );
  expect(operationKeyOf({ 'idempotency-key': '  ' })).toBeUndefined();
});
