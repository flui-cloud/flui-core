import { componentFactsKey } from '../data-capabilities/component-facts';
import { AccessVariables, DEFAULT_VARIABLES } from './model-access.core';

/**
 * Where a catalog application looks for a model, when it is not under the
 * names most use. Only what the image reads at every start: what it copies
 * into its own settings once would not follow a change.
 */
export const COMPONENT_MODEL_VARIABLES: Readonly<
  Record<string, AccessVariables>
> = {
  'metabase/metabase': {
    address: 'MB_LLM_VLLM_API_BASE_URL',
    key: 'MB_LLM_VLLM_API_KEY',
    model: 'MB_LLM_METABOT_PROVIDER',
    modelAs: 'vllm/{model}',
    fixed: { MB_LLM_ALLOWED_NETWORKS: 'allow-private' },
  },
  'activepieces/app': {
    ...DEFAULT_VARIABLES,
    reach: 'AP_SSRF_ALLOW_LIST',
    setIn:
      'Platform admin, AI Center, Providers, Add key, Other (OpenAI Compatible), with Authorization as the header of the key',
    pasteAs: 'Bearer {key}',
  },
};

export function variablesOf(
  labels: Record<string, string> | null | undefined,
): AccessVariables {
  const key = componentFactsKey(labels);
  return (key && COMPONENT_MODEL_VARIABLES[key]) || DEFAULT_VARIABLES;
}
