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
Checked 1 service: web.
Found 1 outage.
"2/2 → 1/2" means: ready pods / wanted pods, before and after the step.

✗ Service/web can have 0 ready pods. It takes 2 ordinary events.
  broken.yaml:25

    start  web runs on node-b, node-c and node-d
    1      the autoscaler scales Deployment/web from 3 to 2
           … 1 more step of the controllers
           the ReplicaSet deletes a pod of web on node-c [web 3/2 → 2/2]
    2      the zone of node-b and node-d fails [web 2/2 → 0/2]

A fix for Deployment/web:
  - HorizontalPodAutoscaler/web: minReplicas: 3
  With it the same search finds no way (324 states).

  Change these fields in your manifests, or save each part as FILE and run its
  command:

    # part of the object: kubectl patch horizontalpodautoscaler web --patch-file FILE
    apiVersion: autoscaling/v2
    kind: HorizontalPodAutoscaler
    metadata:
      name: web
    spec:
      minReplicas: 3

Searched 343 states in 0.0 s: up to 2 events from {scale-down, zone-failure}; at
most 1 failure; at most 1 drain at the same time; 4 invented nodes in 2 zones
with unlimited room.
```

`--help` lists all options. The exit code is 0 when nothing was found, 1 when something was found, 2 for wrong
input, 3 when the search stopped at its limit, and 4 when a replay went another way than the model.

"Smallest change" means the smallest among a fixed set of changes that unlucky knows, at most 3 at once: more
replicas, other rollout limits, another budget, spread and affinity rules, limits of an autoscaler and the like. Each
fix is searched together with all workloads that it meets, and with the fixes before it, so all of them together hold.

## GitHub Actions

```yaml
- uses: actions/checkout@v5
- uses: JustinRaver/unlucky@v1
  with:
    paths: k8s
    args: --nodes 5
```

Findings become annotations on the lines of the manifests, one more annotation has the bounds and the notes, and the
job fails when there is a finding. To accept what is there today and fail only for something new, commit a baseline:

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
repeats one of them on a control plane of Kubernetes v1.36.1. Of 240 random findings with all kinds of event, 234
came true step by step. The other 6 cannot be repeated at will, and the replay says so: in 4 of them several
controllers race for the last room of a quota, 1 depends on the random order in which a DaemonSet replaces its pods, and
1 has pods that name a deleted node. Those are seeds 24001 to 27078; seeds below 24000 were used while fixing. This
control plane is
[kwok](https://kwok.sigs.k8s.io): the real API server, scheduler and controllers, but no containers. The replay also
steers it to follow the story: it chooses among the nodes that the scheduler allows, and among equal pods that a
controller may delete.

**Does the model allow what Kubernetes does?** `npm run conformance` runs random workloads and events on both and
compares every settled state. @@CONF@@ See
[docs/MODEL.md](docs/MODEL.md#comparison-with-a-real-control-plane).

**Do the shortcuts of the search lose something?** `node bench/shortcuts.ts` compares them with one search of
everything. 6,000 random cases with the simplified cluster and 10,000 with groups of workloads: 0 differences. These
cases were not used while fixing.

**Do the fixes hold?** `node bench/patches.ts` writes the printed patches into random manifests, one by one and all
together, and searches again. 5,000 random cases with 1,651 patches, and 285 sets of several patches: every one holds.

**Do linters find the same?** `node bench/linters/run.mjs` gives the broken and the repaired version of the 16
[scenarios](scenarios) to two linters. With their default checks,
[kube-score](https://github.com/zegl/kube-score) tells 2 of the 16 pairs apart and
[kube-linter](https://github.com/stackrox/kube-linter) 3; with every optional check, 2 and 4. That is no surprise and no
fault: they check single objects against good practice, which unlucky does not do, and most of these outages come from
several objects and an order of events.

Speed, `npm run bench`: a Deployment, a Service and a PodDisruptionBudget with `maxUnavailable: 1`, all default
events, 2 events at most. "Spread over" is a hard topology spread constraint. Measured on a shared Mac under
heavy load.

| Replicas | Nodes | Spread over |    States | Seconds | States per second |  Memory | Answer           |
| -------: | ----: | ----------- | --------: | ------: | ----------------: | ------: | ---------------- |
|        2 |     3 | free        |       437 |    0.03 |               17k |   86 MB | outage, 1 event  |
|        3 |     3 | free        |     1,002 |    0.04 |               25k |   89 MB | outage, 1 event  |
|        5 |     5 | free        |     3,943 |    0.11 |               34k |   96 MB | outage, 1 event  |
|        8 |     8 | free        |    16,303 |    1.77 |                9k |  134 MB | outage, 1 event  |
|       10 |    10 | free        |    44,373 |    1.70 |               26k |  141 MB | outage, 1 event  |
|        2 |     3 | zone        |       216 |    0.03 |                6k |   83 MB | outage, 2 events |
|        3 |     3 | zone        |       623 |    0.02 |               34k |   87 MB | holds            |
|        5 |     5 | zone        |   102,139 |    0.57 |              180k |  115 MB | holds            |
|        8 |     8 | zone        | 1,205,963 |    7.02 |              172k |  316 MB | holds            |
|       10 |    10 | zone        |   791,291 |    4.77 |              166k |  217 MB | holds            |
|        2 |     3 | node        |       216 |    0.02 |               13k |   83 MB | outage, 2 events |
|        3 |     3 | node        |       623 |    0.07 |                9k |   87 MB | holds            |
|        5 |     5 | node        |    50,843 |    0.43 |              118k |  100 MB | outage, 2 events |
|        8 |     8 | node        | 1,009,404 |    7.37 |              137k |  259 MB | holds            |
|       10 |    10 | node        | 6,461,074 |   61.69 |              105k | 1064 MB | unfinished       |

A hard spread over ten nodes is slow: the default limit of 60 seconds of CPU time ends that search first, and the
command says what it did not finish and ends with exit code 3. A smaller `--budget`, fewer kinds of events with
`--allow` or a larger `--max-seconds` help.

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
