import { workspaceImage } from './workspace-image.config';

describe('workspaceImage', () => {
  it('is known only by digest, or not at all', () => {
    const known = workspaceImage({});
    if (known !== null) expect(known).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('can be another one, named on purpose', () => {
    expect(workspaceImage({ WORKSPACE_IMAGE: ' my/own:1 ' })).toBe('my/own:1');
  });
});
