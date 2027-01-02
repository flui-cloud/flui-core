import {
  gatewayChanges,
  gatewaySetup,
  keyAliasOf,
  ownerOf,
  ModelOrigin,
  modelsLost,
  setupFingerprint,
  splitModelName,
  WantedAccess,
} from './model-access.core';

const cloud: ModelOrigin = {
  prefix: 'mistral',
  address: 'https://models.example/v1',
  secret: 'provider-key',
};
const own: ModelOrigin = {
  prefix: 'ollama-ab12cd',
  address: 'http://ollama-ab12cd-svc.p.svc.cluster.local:11434/v1',
  secret: null,
};
const access = (over: Partial<WantedAccess> = {}): WantedAccess => ({
  id: 'one',
  models: ['mistral/large'],
  tokensPerMonth: null,
  requestsPerMinute: null,
  secret: 'sk-flui-1',
  ...over,
});

describe('what the gateway of a cluster holds', () => {
  it('reads the name of a model that has slashes of its own', () => {
    expect(splitModelName('hub/Qwen/Qwen3-8B')).toEqual({
      prefix: 'hub',
      model: 'Qwen/Qwen3-8B',
    });
    expect(splitModelName('large')).toBeNull();
    expect(splitModelName('mistral/')).toBeNull();
  });

  it('never takes the key of a provider no application uses', () => {
    const setup = gatewaySetup(
      [access({ models: ['ollama-ab12cd/qwen3'] })],
      [cloud, own],
    );
    expect(setup.models.map((m) => m.name)).toEqual(['ollama-ab12cd/qwen3']);
    expect(JSON.stringify(setup)).not.toContain('provider-key');
  });

  it('gives no key to an application whose models are all gone, as such a key would open every model', () => {
    const setup = gatewaySetup([access()], [own]);
    expect(setup).toEqual({ models: [], keys: [] });
    expect(modelsLost(access(), [own])).toEqual(['mistral/large']);
  });

  it('holds a model two applications use once, and a key for each', () => {
    const setup = gatewaySetup(
      [access(), access({ id: 'two', secret: 'sk-flui-2' })],
      [cloud],
    );
    expect(setup.models).toHaveLength(1);
    expect(setup.keys).toHaveLength(2);
  });

  it('counts a limit in tokens', () => {
    const [key] = gatewaySetup(
      [access({ tokensPerMonth: 2_000_000 })],
      [cloud],
    ).keys;
    expect(key.budget).toBeCloseTo(2);
    expect(gatewaySetup([access()], [cloud]).keys[0].budget).toBeNull();
  });

  it('sees a provider key that was replaced', () => {
    const before = gatewaySetup([access()], [cloud]);
    const after = gatewaySetup([access()], [{ ...cloud, secret: 'another' }]);
    expect(setupFingerprint(after)).not.toBe(setupFingerprint(before));
    const changes = gatewayChanges(after, {
      modelIds: before.models.map((m) => m.id),
      keys: before.keys.map((k) => ({ ...k, spent: 0 })),
    });
    expect(changes.addModels).toEqual(after.models);
    expect(changes.removeModels).toEqual([before.models[0].id]);
    expect(changes.updateKeys).toHaveLength(1);
  });

  it('puts another key in the place of the one an application had, with what it used this month', () => {
    const renewed = gatewaySetup([access({ secret: 'sk-flui-9' })], [cloud]);
    const changes = gatewayChanges(renewed, {
      modelIds: renewed.models.map((m) => m.id),
      keys: [
        { alias: keyAliasOf(access()), owner: ownerOf('one'), spent: 1.5 },
        { alias: 'flui-two-1', owner: ownerOf('two'), spent: 9 },
      ],
    });
    expect(changes.addKeys).toEqual([{ ...renewed.keys[0], spent: 1.5 }]);
    expect(changes.removeKeys).toEqual([keyAliasOf(access()), 'flui-two-1']);
  });

  it('leaves what somebody added by hand', () => {
    const changes = gatewayChanges(gatewaySetup([], []), {
      modelIds: ['by-hand', 'flui-old'],
      keys: [
        { alias: 'chat', owner: null, spent: 0 },
        { alias: 'flui-old', owner: null, spent: 0 },
      ],
    });
    expect(changes.removeModels).toEqual(['flui-old']);
    expect(changes.removeKeys).toEqual(['flui-old']);
  });

  it('is the same whatever order the applications come in', () => {
    const two = access({
      id: 'two',
      secret: 'sk-flui-2',
      models: ['ollama-ab12cd/q', 'mistral/large'],
    });
    expect(setupFingerprint(gatewaySetup([access(), two], [cloud, own]))).toBe(
      setupFingerprint(gatewaySetup([two, access()], [own, cloud])),
    );
  });
});
