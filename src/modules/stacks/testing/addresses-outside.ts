type Row = Record<string, any>;

const MIDDLEWARES = 'traefik.ingress.kubernetes.io/router.middlewares';

export class Died extends Error {}

/** A cluster and a DNS zone in memory, and what a visitor gets at each name. */
export function addressesOutside() {
  const life = { calls: 0, dieAt: 0, dead: false };
  const timeline: string[] = [];
  const things = new Map<string, Row>();
  const records: Row[] = [];
  /** Every moment a host answered a stranger. */
  const exposed: string[] = [];
  const outside = {
    relay: true,
    wildcard: true,
    certificate: 'True' as 'True' | 'False' | 'Failed',
    proxy: true,
    foreignHost: null as string | null,
    dnsDown: false,
    clusterDown: false,
    /** Whoever asks from where Flui is gets a refusal. */
    filtered: false,
  };

  const key = (kind: string, ns: string, name: string) =>
    `${kind}/${ns}/${name}`;
  const answersAt = (host: string): 'nothing' | 'sign_in' | 'open' => {
    const routes = [...things.values()].filter(
      (t) => t.kind === 'Ingress' && t.spec.rules[0].host === host,
    );
    if (!routes.length) return 'nothing';
    const each = routes.map((route) => {
      const refs = String(route.metadata.annotations?.[MIDDLEWARES] ?? '')
        .split(',')
        .filter(Boolean);
      const found = refs.map((ref) =>
        [...things.values()].find(
          (t) =>
            t.kind === 'Middleware' &&
            ref === `${t.metadata.namespace}-${t.metadata.name}@kubernetescrd`,
        ),
      );
      if (found.some((m) => !m)) return 'nothing' as const;
      return found.some((m) => m.spec.forwardAuth) ? 'sign_in' : 'open';
    });
    return each.includes('open') ? 'open' : (each[0] as 'nothing' | 'sign_in');
  };
  const changed = (what: string) => {
    timeline.push(what);
    for (const thing of things.values()) {
      if (thing.kind !== 'Ingress') continue;
      const { host } = thing.spec.rules[0];
      if (answersAt(host) === 'open') exposed.push(`${host} after ${what}`);
    }
  };
  /** Everything that writes something: where a worker can die, before it and after it. */
  const mortal = <T extends object>(target: T, methods: string[]): T =>
    new Proxy(target, {
      get(on, name) {
        const value: unknown = Reflect.get(on, name, on);
        if (typeof value !== 'function' || !methods.includes(String(name))) {
          return value;
        }
        return async (...args: unknown[]) => {
          if (life.dead) throw new Died();
          const die = () => {
            if (++life.calls !== life.dieAt) return;
            life.dead = true;
            throw new Died();
          };
          die();
          const answer = await value.apply(on, args);
          die();
          return answer;
        };
      },
    });

  const kubernetes = mortal(
    {
      patchKubeconfigServer: (k: string) => k,
      applyManifest: async (_k: string, text: string) => {
        if (outside.clusterDown) throw new Error('connect ECONNREFUSED');
        const thing = JSON.parse(text, (_n, v) => (v === null ? undefined : v));
        const { name, namespace } = thing.metadata;
        things.set(key(thing.kind, namespace, name), thing);
        changed(`${thing.kind} ${name}`);
      },
      getResource: async (
        _k: string,
        kind: string,
        name: string,
        ns: string,
      ) => {
        const found = things.get(key(kind, ns, name)) ?? null;
        if (kind !== 'Certificate') return found;
        const wanted = [...things.values()].some(
          (t) =>
            t.kind === 'Ingress' &&
            t.metadata.annotations['cert-manager.io/cluster-issuer'] &&
            t.spec.tls?.[0].secretName === name,
        );
        if (!wanted) return null;
        const status = outside.certificate === 'True' ? 'True' : 'False';
        const reason = outside.certificate === 'Failed' ? 'Failed' : 'Pending';
        return {
          status: {
            conditions: [
              { type: 'Ready', status, reason, message: 'ACME order 42: rate' },
              ...(reason === 'Failed'
                ? [{ type: 'Issuing', status: 'False', reason: 'Failed' }]
                : [{ type: 'Issuing', status: 'True' }]),
            ],
          },
        };
      },
      deleteResource: async (
        _k: string,
        kind: string,
        name: string,
        ns: string,
      ) => {
        if (things.delete(key(kind, ns, name))) changed(`no ${kind} ${name}`);
      },
      listResourcesByLabel: async (_k: string, kind: string, ns: string) =>
        [...things.values()].filter(
          (t) => t.kind === kind && t.metadata.namespace === ns,
        ),
      listResourcesOrThrow: async (
        _k: string,
        kind: string,
        label: string,
        ns: string,
      ) => {
        const [name, value] = label.split('=');
        return [...things.values()].filter(
          (t) =>
            t.kind === kind &&
            t.metadata.namespace === ns &&
            t.metadata.labels[name] === value,
        );
      },
      listCrdResources: async (_k: string, kind: string) =>
        [...things.values()].filter((t) => t.kind === kind),
      readObject: async () => null as Row | null,
    },
    ['applyManifest', 'deleteResource'],
  );
  let serial = 0;
  const provider = mortal(
    {
      listRecords: async () => {
        if (outside.dnsDown)
          throw new Error('The DNS provider does not answer');
        return records.map((r) => ({ ...r }));
      },
      setRecordValues: async ({ name, type, values, ttl, labels }: Row) => {
        const others = records.filter(
          (r) => r.name !== name || r.type !== type,
        );
        const made = values.map((value: string) => ({
          recordId: `r${++serial}`,
          name,
          type,
          value,
          ttl,
          labels,
        }));
        records.splice(0, records.length, ...others, ...made);
        changed(`record ${name}`);
        return made;
      },
      deleteRecord: async (_z: string, recordId: string) => {
        const at = records.findIndex((r) => r.recordId === recordId);
        if (at >= 0) changed(`no record ${records.splice(at, 1)[0].name}`);
      },
    },
    ['setRecordValues', 'deleteRecord'],
  );
  return {
    life,
    timeline,
    things,
    records,
    exposed,
    outside,
    answersAt,
    mortal,
    kubernetes,
    provider,
  };
}
