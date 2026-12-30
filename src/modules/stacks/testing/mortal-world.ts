/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
class Died extends Error {}

/** A worker that can die at any call to something that keeps or does anything. */
export function mortalWorld() {
  const life = { dead: false, calls: 0, dieAt: 0, silent: false };
  const calls: string[] = [];
  const mortal = <T extends object>(name: string, target: T): T =>
    new Proxy(target, {
      get(on, key) {
        const value = Reflect.get(on, key, on);
        if (typeof value !== 'function' || key === 'create') return value;
        return async (...args: unknown[]) => {
          const die = (when: string) => {
            if (life.dead) throw new Died(`${name}.${String(key)}`);
            if (++life.calls !== life.dieAt) return;
            life.dead = true;
            throw new Died(`${when} ${name}.${String(key)}`);
          };
          die('before');
          calls.push(`${name}.${String(key)}`);
          const answer = await value.apply(on, args);
          die('after');
          return answer;
        };
      },
    });

  return { life, calls, mortal };
}

export type Life = ReturnType<typeof mortalWorld>['life'];
