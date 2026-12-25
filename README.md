# unlucky

Finds the shortest sequence of ordinary events (a rollout, a node drain, a node failure, an autoscaler) that
takes a Kubernetes service down or leaves a drain or rollout stuck for ever. It searches all orders of these
events on a model of the Kubernetes controllers, can repeat what it finds on a real control plane, and can look
for the smallest change that prevents it.

## Install and use

Node.js 20 or newer. `replay` also needs Docker.

```sh
npx github:JustinRaver/unlucky ./k8s                           # files and folders
helm template ./chart | npx github:JustinRaver/unlucky -       # a pipe
npx github:JustinRaver/unlucky --from-context                  # nodes and objects of a cluster, read-only
npx github:JustinRaver/unlucky fix ./k8s                       # also look for the smallest change
npx github:JustinRaver/unlucky replay ./k8s                    # repeat it on a real control plane
```

EXAMPLE

`unlucky --help` lists all options. The exit code is 0 when nothing was found, 1 when something was found, 2 for
wrong input, 3 when the search stopped at its limit, and 4 when a replay went another way than the model.

In GitHub Actions, `--format github` writes annotations on the lines of the manifests:

```yaml
- run: npx github:JustinRaver/unlucky --format github ./k8s
```

The same engine runs in a browser: `import { check, parseManifests, defaultNodes } from 'unlucky'`.

## Measurements

MEASUREMENTS

## More

- [docs/MODEL.md](docs/MODEL.md): what is modelled, what is not, and where the model and Kubernetes differ
- [docs/JSON.md](docs/JSON.md): the JSON output
- [scenarios/](scenarios): 16 known ways to lose a service, each with a repaired version

## Development

```sh
npm install
npm test                 # unit tests and scenarios
npm run conformance      # random cases against a real control plane, needs Docker
npm run bench
```

MIT licence.
