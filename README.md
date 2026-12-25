# unlucky

Finds the shortest sequence of ordinary events (a rollout, a node drain, a node failure, an autoscaler) that
takes a Kubernetes service down or leaves a drain or rollout stuck for ever. Within the bounds that you give, it
searches all orders of these events on a model of the Kubernetes controllers. It can repeat what it finds on a
real control plane, and it can look for a small change that prevents it.

## Install and use

Node.js 20 or newer. `replay` also needs Docker and downloads an image of about 600 MB.

```sh
curl -LO https://github.com/JustinRaver/unlucky/releases/latest/download/unlucky.mjs

node unlucky.mjs ./k8s                            # files and folders
helm template ./chart | node unlucky.mjs -        # a pipe
kubectl kustomize ./overlay | node unlucky.mjs -
node unlucky.mjs --from-context                   # nodes and objects of a cluster, read-only
node unlucky.mjs fix ./k8s                        # also look for the smallest change
node unlucky.mjs replay ./k8s                     # repeat it on a real control plane
```

## What it assumes

Without more options, the answer is about this:

- **3 invented nodes in 3 zones with unlimited room.** Describe yours with `--nodes`, `--zones`, `--cpu` and
  `--memory`, with a [cluster file](#cluster-file), or with `--from-context`.
- **2 events, at most 1 of them a failure** (`--budget`, `--failures`), and one drain at a time (`--drains`).
- **Up means one ready pod** (`--min`).
- **Only the objects that you give.** An autoscaler or a budget that is not in the files does not exist.
- **The scheduler places pods as its default scores prefer.** What needs another placement is marked with `~` and
  does not change the exit code, unless you give `--any-placement`.

The output repeats these bounds in one line. [docs/MODEL.md](docs/MODEL.md) says what is modelled and what is not.

## Example

`scenarios/11-scale-down-breaks-spread`:

```
$ node unlucky.mjs fix --allow scale-down,zone-failure --nodes 4 --zones 2 broken.yaml
@@EXAMPLE@@
```

`--help` lists all options. The exit code is 0 when nothing was found, 1 when something was found, 2 for wrong
input, 3 when the search stopped at its limit, and 4 when a replay went another way than the model.

"Smallest change" means the smallest among a fixed set of changes that unlucky knows, at most 3 at once: more
replicas, other rollout limits, another budget, spread and affinity rules, limits of an autoscaler and the like.

## GitHub Actions

```yaml
- uses: actions/checkout@v5
- uses: JustinRaver/unlucky@v1
  with:
    paths: k8s
    args: --nodes 5
```

Findings become annotations on the lines of the manifests, one more annotation has the bounds and the notes, and the
job fails when there is a finding. To accept what is
there today and fail only for something new, commit a baseline:

```sh
node unlucky.mjs --nodes 5 --json k8s > unlucky-baseline.json
```

```yaml
    args: --nodes 5 --baseline unlucky-baseline.json
```

A finding is in the baseline when the same thing goes wrong with the same object by the same kinds of events.

## Cluster file

```yaml
nodes:
  - name: general # with a count: general-1, general-2, …
    count: 4
    zones: [a, b] # in turn; or `zone: a` for all
    cpu: 4
    memory: 16Gi
  - name: gpu
    zone: a
    cpu: 8
    labels: { pool: gpu }
    taints: ['gpu=yes:NoSchedule']
```

All fields are optional; `pods` and `ephemeral-storage` exist, too. Room that is not given has no limit, except that
a node takes 110 pods. `Node` objects among the manifests work as well.

## As a library

The engine uses no Node.js module, so it also runs in a browser.

```js
import { check, defaultNodes, parseManifests, renderText } from 'unlucky';

const manifests = parseManifests([{ name: 'web.yaml', text: yamlText }]);
const report = check(manifests); // 3 invented nodes and the default options
const strict = check(manifests, defaultNodes(5, 3), { model: { budget: 3 } });
console.log(report.verdict, renderText(report, { color: false, verbose: false, all: false }));
```

A release also has `unlucky-web.mjs`, one file for a page: `analyse(yamlText, { nodes: 5, cpu: '4', fix: true })`
returns `{ report, text }`, the object of `--json` and the printed text. `parseClusterFile(text, name)` reads a
cluster file. [docs/JSON.md](docs/JSON.md) describes the report.

## Evidence

**Is every chain real?** `node bench/replay.ts` takes random manifests, lets the search find the smallest chains and
repeats one of them on a control plane of Kubernetes v1.36.1. @@REPLAY@@ This control plane is
[kwok](https://kwok.sigs.k8s.io): the real API server, scheduler and controllers, but no containers. The replay also
steers it to follow the story: it chooses among the nodes that the scheduler allows, and among equal pods that a
controller may delete.

**Does the model allow what Kubernetes does?** `npm run conformance` runs random workloads and events on both and
compares every settled state. @@CONF@@ See
[docs/MODEL.md](docs/MODEL.md#comparison-with-a-real-control-plane).

**Do the shortcuts of the search lose something?** `node bench/shortcuts.ts` compares them with one search of
everything. @@SHORTCUTS@@

**Do linters find the same?** `node bench/linters/run.mjs` gives the broken and the repaired version of the 16
[scenarios](scenarios) to two linters. @@LINT@@

Speed, `npm run bench`: a Deployment, a Service and a PodDisruptionBudget with `maxUnavailable: 1`, all default
events, 2 events at most. "Spread over" is a hard topology spread constraint. Measured on a shared Mac under
heavy load.

| Replicas | Nodes | Spread over |     States | Seconds | States per second |  Memory | Answer           |
| -------: | ----: | ----------- | ---------: | ------: | ----------------: | ------: | ---------------- |
|        2 |     3 | free        |        547 |    0.07 |                8k |   81 MB | outage, 1 events |
|        3 |     3 | free        |      1,578 |    0.05 |               31k |   79 MB | outage, 1 events |
|        5 |     5 | free        |     14,625 |    0.22 |               68k |   89 MB | outage, 1 events |
|        8 |     8 | free        |    216,303 |    2.29 |               94k |  158 MB | outage, 1 events |
|       10 |    10 | free        |    244,374 |    2.34 |              104k |  194 MB | outage, 1 events |
|        2 |     3 | zone        |        216 |    0.02 |               11k |   78 MB | outage, 2 events |
|        3 |     3 | zone        |        623 |    0.03 |               22k |   81 MB | holds            |
|        5 |     5 | zone        |    102,139 |    0.80 |              128k |  109 MB | holds            |
|        8 |     8 | zone        |  1,205,963 |    9.58 |              126k |  306 MB | holds            |
|       10 |    10 | zone        |    791,291 |    6.80 |              116k |  228 MB | holds            |
|        2 |     3 | node        |        216 |    0.01 |               24k |   78 MB | outage, 2 events |
|        3 |     3 | node        |        623 |    0.01 |               53k |   79 MB | holds            |
|        5 |     5 | node        |     50,843 |    0.45 |              114k |   95 MB | outage, 2 events |
|        8 |     8 | node        |  1,009,404 |    9.01 |              112k |  246 MB | holds            |
|       10 |    10 | node        | 15,568,584 |  170.88 |               91k | 2468 MB | holds            |

A hard spread over ten nodes is slow, and it does not fit in the default limit of 8 million states: the command
then ends with exit code 3. A smaller `--budget` or fewer kinds of events with `--allow` make the search smaller.

## More

- [docs/MODEL.md](docs/MODEL.md): what is modelled, what is not, and where the model and Kubernetes differ
- [docs/JSON.md](docs/JSON.md): the JSON output
- [scenarios/](scenarios): 16 known ways to lose a service, each with a repaired version. The options that each one
  needs are in its `scenario.yaml`. Three repaired versions still show a finding on purpose, which `leaves` names there:
  something has to wait, because the cluster is full or the new version is broken.

## Development

```sh
npm install
npm test                 # unit tests and scenarios
npm run bundle           # dist/unlucky.mjs and dist/unlucky-web.mjs
npm run conformance      # random cases against a real control plane, needs Docker
npm run bench
```

MIT licence.
