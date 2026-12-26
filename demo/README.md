# The Flui demo

One container with the API and the dashboard of a release, a database, and a simulated cloud provider and cluster around them. A person opens it on their own computer, changes a network, sees applications run out of room, and approves the server that solves it. Nothing in it is real, and it makes no outside connections.

```bash
docker run -d --name flui-demo -p 127.0.0.1:4280:4280 ghcr.io/flui-cloud/demo:<release>
```

Then open http://localhost:4280. To use another port, change it on both sides and say so: `-p 127.0.0.1:5000:5000 -e FLUI_DEMO_PORT=5000`.

`docker exec flui-demo flui-demo` lists what the simulation can be told: more visitors, a server that fails to start, back to the first day, and the command that connects an agent.

## How it is made

| File               | What it does                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------- |
| `start.js`         | Starts everything, answers the simulation's own commands, resets                         |
| `lib/front.js`     | The only door: serves the dashboard, passes the rest to Flui, labels what an agent reads |
| `lib/fence.js`     | The changes that are simulated; every other one is refused with the reason               |
| `lib/provider.js`  | The provider's API, answered from memory                                                 |
| `lib/fleet.js`     | The simulated servers, and where each copy of an application runs                        |
| `lib/cluster.js`   | The cluster's API: a closed list of reads                                                |
| `lib/telemetry.js` | Measurements and log lines, made from the example world                                  |
| `lib/egress.js`    | Refuses and records every connection that leaves the container                           |
| `seed.js`          | Runs while the image is built: the first day, with one server                            |

Flui itself is not changed: it is the released build, pointed at the simulation.

## Checks

```bash
pnpm run demo:test                      # the simulation on its own
node demo/build-world.js                # needed before building the image
docker build -f demo/Dockerfile --build-arg API_IMAGE=… --build-arg WEB_IMAGE=… -t flui-demo .
node demo/test/image.mjs                # walks a running demo; --slow adds the server that never starts
```

The last one fails when Flui asks the provider or the cluster for something the simulation does not declare, or tries to reach the outside. A new dependency is then added to the closed list, or answered as missing, on purpose.

## What it does not do

It does not build or run applications, keep real credentials, open a shell on a server, or remove a server: removing one drains it over a connection to the server itself. _Start again_ goes back to one server.
