import { WorkflowGeneratorService } from '../../repositories/services/workflow-generator.service';
import { buildValuesIn } from './build-values.core';

const workflow = (buildArgs?: Record<string, string>) =>
  new WorkflowGeneratorService().generateWorkflowV3({
    appSlug: 'shop',
    repoName: 'shop',
    githubOwner: 'acme',
    branchName: 'main',
    fluiAppId: 'a1',
    fluiWebhookUrl: 'https://api.example.test/webhook',
    buildArgs,
  } as never);

describe('what a build put inside the image', () => {
  it('is nothing when the workflow Flui wrote passes nothing', () => {
    expect(buildValuesIn(workflow())).toEqual({ state: 'none' });
  });

  it('is told by name and never by value', () => {
    const found = buildValuesIn(
      workflow({
        PUBLIC_API_URL: 'https://staging.example.test/?a=b',
        API_KEY: 'written-by-an-earlier-flui',
      }).replace('written-by-an-earlier-flui', '${{ secrets.STAGING_KEY }}'),
    );
    expect(found).toEqual({
      state: 'present',
      names: ['API_KEY', 'PUBLIC_API_URL'],
    });
    expect(JSON.stringify(found)).not.toMatch(/staging/i);
  });

  it('is not known once somebody added a step of their own', () => {
    const edited = workflow().replace(
      '      - name: Build and push\n',
      '      - name: Settings\n        run: echo "KEY=1" > .env\n\n      - name: Build and push\n',
    );
    expect(edited).toContain('> .env');
    expect(buildValuesIn(edited)).toMatchObject({ state: 'unknown' });
  });

  it.each([
    ['an action Flui does not use', '        uses: someone/dotenv@v1'],
    ['a step with neither', '        id: nothing'],
  ])('is not known with %s', (_what, body) => {
    const edited = workflow().replace(
      '      - name: Build and push\n',
      `      - name: Extra\n${body}\n\n      - name: Build and push\n`,
    );
    expect(buildValuesIn(edited).state).toBe('unknown');
  });

  it.each([
    ['secrets given to the build', 'secrets: |\n            npm=x'],
    ['values worked out elsewhere', 'build-args: ${{ env.ARGS }}'],
  ])('is not known with %s', (_what, option) => {
    const edited = workflow().replace(
      '          cache-from: type=gha\n',
      `          ${option}\n          cache-from: type=gha\n`,
    );
    expect(buildValuesIn(edited).state).toBe('unknown');
  });

  it.each([
    ['no build in it', 'jobs:\n  a:\n    steps:\n      - run: make\n'],
    ['a job kept elsewhere', 'jobs:\n  a:\n    uses: acme/ci/.github/x.yml@v1'],
    ['no jobs', 'name: x'],
    ['no YAML at all', ':\n  - ]['],
  ])('is not known with %s', (_what, text) => {
    expect(buildValuesIn(text).state).toBe('unknown');
  });
});
