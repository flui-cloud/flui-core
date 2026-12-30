import { DockerHubService } from './dockerhub.service';

describe('DockerHubService.verifyImage', () => {
  const asked = async (imageRef: string): Promise<string> => {
    const fetched = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: false, status: 404 } as Response);
    await new DockerHubService().verifyImage(imageRef).catch(() => undefined);
    const [url] = fetched.mock.calls[0];
    fetched.mockRestore();
    return String(url);
  };

  it('looks up the tag of an image that also names its content', async () => {
    const pinned = `nginx:1.25@sha256:${'a'.repeat(64)}`;
    expect(await asked(pinned)).toBe(await asked('nginx:1.25'));
    expect(await asked(pinned)).toMatch(/library\/nginx\/tags\/1\.25$/);
  });
});
