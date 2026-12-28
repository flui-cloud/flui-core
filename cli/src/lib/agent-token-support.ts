import { parseSecretsIndex } from '../../../src/modules/platform-updates/utils/install-values.util';
import { getScriptsBaseUrl } from '../config/bootstrap.config';

/**
 * Whether the release about to be installed hands the platform the token its
 * workers join with. A release that does not would leave the first server
 * asking for a token the platform never learned, and every worker refused:
 * when in doubt the cluster keeps a single token, as before.
 */
export async function releaseKeepsAgentToken(
  useLatest: boolean,
): Promise<boolean> {
  const manifests = getScriptsBaseUrl(useLatest).replace(
    '/scripts',
    '/manifests',
  );
  try {
    const answer = await fetch(`${manifests}/SECRETS`, {
      signal: AbortSignal.timeout(10_000),
    });
    return (
      answer.ok && parseSecretsIndex(await answer.text()).has('K3S_AGENT_TOKEN')
    );
  } catch {
    return false;
  }
}
