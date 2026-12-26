# unlucky

Finds the shortest chain of ordinary events that takes a Kubernetes service down: a rollout, a drained node, a machine
that dies, an autoscaler that scales down. It reads your manifests, needs no cluster, and answers in seconds.

**[Try it in your browser](https://justinraver.github.io/unlucky/)**

[This service](scenarios/17-budget-counts-dead-node/broken.yaml) does what the guides say. Its pods are spread over
three zones, an autoscaler keeps at least two of them, and a disruption budget lets only one go at a time:

```
$ node unlucky.mjs fix --nodes 6 --zones 3 web.yaml
Checked 1 service: web.
Found 1 outage.
"2/2 → 1/2" means: ready pods / wanted pods, before and after the step.

✗ Service/web can have 0 ready pods. It takes 2 ordinary events.
  web.yaml:22

    start  web runs on node-e and node-f
    1      you drain node-e (kubectl drain)
    2      node-f fails [web 2/2 → 1/2]
           the drain evicts a pod of web: PodDisruptionBudget/web asks for 1
           healthy pod and counts 2, because Kubernetes has not noticed yet that
           node-f is dead [web 1/2 → 0/2]

A fix for Deployment/web:
  - HorizontalPodAutoscaler/web: minReplicas: 3
  With it the same search finds no way (20,218 states).

  Change these fields in your manifests, or save each part as FILE and run its
  command:

    # part of the object: kubectl patch horizontalpodautoscaler web --patch-file FILE
    apiVersion: autoscaling/v2
    kind: HorizontalPodAutoscaler
    metadata:
      name: web
    spec:
      minReplicas: 3

Searched 12,241 states in 0.2 s: up to 2 events from {rollout, drain,
node-failure, zone-failure, crash, scale-down}; at most 1 failure; at most 1
drain at the same time; 6 invented nodes in 3 zones with unlimited room.
```

No single object is wrong here, so no check of single objects can see it. unlucky has a model of the Kubernetes
controllers: the scheduler, rollouts, budgets, evictions, autoscalers, quotas and what happens when a machine dies. On
this model it searches **all** orders of events within the bounds that you give. So it finds the shortest chain, and
when it finds none, there is none within these bounds. And you need not believe the model: `unlucky replay` repeats the
chain on a real control plane.

## Install and use

One file, for Node.js 20 or newer. Only `replay` needs more: Docker, and an image of about 600 MB.

```sh
curl -LO https://github.com/JustinRaver/unlucky/releases/latest/download/unlucky.mjs

node unlucky.mjs ./k8s                            # files and folders
helm template ./chart | node unlucky.mjs -        # a pipe
kubectl kustomize ./overlay | node unlucky.mjs -
node unlucky.mjs --from-context                   # nodes and objects of a cluster, read-only
node unlucky.mjs fix ./k8s                        # also look for the smallest change
node unlucky.mjs replay ./k8s                     # repeat it on a real control plane
node unlucky.mjs --before ./old ./new             # can this change be applied to what runs?
```

`--help` lists all options. The exit code is 0 when nothing was found, 1 when something was found, 2 for wrong
input, 3 when the search stopped at its limit, and 4 when a replay went another way than the model.

"Smallest change" means the smallest among a fixed set of changes that unlucky knows, at most 3 at once: more
replicas, other rollout limits, another budget, spread and affinity rules, limits of an autoscaler and the like. Each
fix is searched together with all workloads that it meets, and with the fixes before it, so all of them together hold.
Whether your program can run more than once is something that only you know.

A fix is also applied to the manifests that you gave, because old pods can keep the new ones away: when it gets stuck in
one step, unlucky prints the two steps that work.

## Check a change

Manifests that are fine can still be impossible to roll out. Here [one pod per zone](test/readme/old.yaml) becomes
[one pod per node](test/readme/shop.yaml), with three pods instead of two. `--budget 0` means no other event:

```
$ git show main:shop.yaml | node unlucky.mjs --nodes 4 --zones 2 --budget 0 --before - shop.yaml
Checked 1 workload without a Service: checkout.
Found 1 stuck rollout.

✗ A rollout of Deployment/checkout can stay stuck for ever. The change alone is
  enough.
  shop.yaml:1

    start  checkout runs on node-c and node-d
    1      you apply the new manifests: version 2 of Deployment/checkout with 3
           replicas instead of 2

  Why
    A pod of checkout (version 2) cannot be placed: node-a and node-c are
    refused by the required anti-affinity against the pod of checkout (version
    1) on node-c; node-b and node-d are refused by the required anti-affinity
    against the pod of checkout (version 1) on node-d.
    Deployment/checkout may not delete an old pod before a new one is ready
    (maxSurge 0, maxUnavailable 1).

Searched 6 states in less than 0.1 s: starting with the change of the manifests;
up to 0 events from {rollout, drain, node-failure, zone-failure, crash,
scale-down}; at most 1 failure; at most 1 drain at the same time; 4 invented
nodes in 2 zones with unlimited room.
```

With `--before` the search starts from a cluster that runs the old manifests, applies the new ones, and goes on from
there with the usual budget of events. `fix` and `replay` take the option, too.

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

## GitHub Actions

```yaml
- uses: actions/checkout@v7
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

A pull request can check its own change against the base branch:

```yaml
on: pull_request
jobs:
  unlucky:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.base_ref }}
          path: .base
      - uses: JustinRaver/unlucky@v1
        with:
          paths: k8s
          before: .base/k8s
```

## For coding agents

[skills/unlucky](skills/unlucky/SKILL.md) tells an agent when to use unlucky, which questions to ask about the cluster,
how to read the result, and how to check the repair. In Claude Code:

```
/plugin marketplace add JustinRaver/unlucky
/plugin install unlucky@unlucky
```

Other agents that know [skills](https://agentskills.io) can use the same folder.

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

## How it is checked

Everything here was measured in public with [the workflow "Evidence"](.github/workflows/evidence.yml), and the numbers
are from [run 51870840344](https://github.com/JustinRaver/unlucky/actions/runs/51870840344). Its random cases were new:
none of them was used while fixing.

**Is every chain real?** `node bench/replay.ts` takes random manifests, lets the search find the smallest chains and
repeats one of them on a control plane of Kubernetes v1.36.1. In the run, 293 of 293 happened there as well: 181
outages, 62 workloads whose pods can never start, and 30 rollouts and 20 drains that can never end. This control plane
is [kwok](https://kwok.sigs.k8s.io): the real API server, scheduler and controllers, but no containers. The replay also
steers it to follow the story: it chooses among the nodes that the scheduler allows, and among equal pods that a
controller may delete.

**Does the model allow what Kubernetes does?** `npm run conformance` runs random workloads and events on both and
compares every settled state. In the run it compared 1,500 clusters with 7,732 settled states: 0 differ. 13 of the
clusters show nothing but a known difference, and 19 were too large to list everything that the model allows. See
[docs/MODEL.md](docs/MODEL.md#comparison-with-a-real-control-plane).

**Do the shortcuts of the search lose something?** `node bench/shortcuts.ts` compares them with one search of
everything. In the run, one shortcut had the same answers in 5,000 random cases and the other in 10,000, with the same
number of events.

**Do the fixes hold?** `node bench/patches.ts` writes the printed patches into random manifests, one by one and all
together, and searches again. In the run it searched 5,000 random cases with a finding: all 1,711 patches and 323 sets
of patches held. 58 more searches reached their limit, and 177 fixes are instructions without a patch.

**Do linters find the same?** `node bench/linters/run.mjs` gives the broken and the repaired version of the 17
[scenarios](scenarios) to two linters. kube-score tells 2 of the 17 pairs apart, and kube-linter 3, or 5 with all of its
checks. That is no surprise and no fault: they check single objects against good practice, which unlucky does not do,
and most of these outages come from several objects and an order of events.

**How fast is it?** `npm run bench`: a Deployment, a Service and a PodDisruptionBudget with `maxUnavailable: 1`, all
default events, 2 events at most. "Spread over" is a hard topology spread constraint. On GitHub's standard Linux
machine:

| Replicas | Nodes | Spread over |     States | Seconds |  Memory | Answer           |
| -------: | ----: | ----------- | ---------: | ------: | ------: | ---------------- |
|        2 |     3 | free        |        437 |    0.11 |  105 MB | outage, 1 event  |
|        3 |     3 | free        |      1,002 |    0.04 |  107 MB | outage, 1 event  |
|        5 |     5 | free        |      4,546 |    0.14 |  113 MB | outage, 1 event  |
|        8 |     8 | free        |     19,264 |    1.15 |  157 MB | outage, 1 event  |
|       10 |    10 | free        |     50,921 |    1.34 |  163 MB | outage, 1 event  |
|        2 |     3 | zone        |        216 |    0.03 |  106 MB | outage, 2 events |
|        3 |     3 | zone        |        623 |    0.02 |  105 MB | holds            |
|        5 |     5 | zone        |    127,018 |    0.60 |  140 MB | holds            |
|        8 |     8 | zone        |  2,689,185 |   12.45 |  584 MB | holds            |
|       10 |    10 | zone        |  1,844,854 |    9.33 |  403 MB | holds            |
|        2 |     3 | node        |        216 |    0.03 |  104 MB | outage, 2 events |
|        3 |     3 | node        |        623 |    0.02 |  107 MB | holds            |
|        5 |     5 | node        |     68,963 |    0.38 |  130 MB | outage, 2 events |
|        8 |     8 | node        |  2,408,662 |   13.71 |  593 MB | holds            |
|       10 |    10 | node        | 11,149,098 |   61.46 | 1825 MB | unfinished       |

The last search stopped at the default limit of 60 seconds. unlucky then says that it has no proof.

## Other tools

- [Kivi](https://github.com/bingzheliu/Kivi) had the idea first: it checks manifests with models of the controllers in
  the model checker SPIN. According to [the paper](https://www.usenix.org/conference/atc24/presentation/liu-bingzhe), it
  leaves out disruption budgets, priorities and StatefulSets.
- [kube-score](https://github.com/zegl/kube-score) and [kube-linter](https://github.com/stackrox/kube-linter) check
  each object against good practice. Use them, too.
- [SimKube](https://github.com/acrlabs/simkube) replays recorded traces on a simulated cluster, and
  [kube-scheduler-simulator](https://github.com/kubernetes-sigs/kube-scheduler-simulator) shows how the scheduler
  decides.
- [Chaos Mesh](https://github.com/chaos-mesh/chaos-mesh) and [Litmus](https://github.com/litmuschaos/litmus) break
  things in a running cluster, including your program. unlucky knows nothing about your program.

## More

- [docs/MODEL.md](docs/MODEL.md): what is modelled, what is not, and where the model and Kubernetes differ
- [docs/JSON.md](docs/JSON.md): the output of `--json`
- [scenarios/](scenarios): 17 known ways to lose a service, each with a repaired version. The options that each one
  needs are in its `scenario.yaml`. Three repaired versions still show a finding on purpose, which `leaves` names there:
  something has to wait, because the cluster is full or the new version is broken.

A release also has `unlucky-web.mjs`, one file for browsers and for your own program. It returns the object of `--json`
and the printed text:

```js
import { analyse } from './unlucky-web.mjs';

const { report, text } = analyse(yamlText, { nodes: 5, cpu: '4', fix: true });
```

To work on unlucky itself:

```sh
npm install
npm test                 # unit tests and scenarios
npm run page             # dist/unlucky.mjs, dist/unlucky-web.mjs and the page in build/site
npm run conformance      # random cases against a real control plane, needs Docker
npm run bench
```

---

Built with [Claude Code](https://claude.com/claude-code). [MIT licence](LICENSE).
