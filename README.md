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

For example, in `scenarios/11-scale-down-breaks-spread`:

```
$ unlucky fix --allow scale-down,zone-failure --nodes 4 --zones 2 broken.yaml
✗ Service/web can have 0 ready pods. It takes 2 ordinary events.
  broken.yaml:25

    start  web runs on node-b, node-c and node-d
    1      the autoscaler scales Deployment/web from 3 to 2
           … 1 more step of the controllers
           the ReplicaSet deletes a pod of web on node-c   web 3/2 → 2/2
    2      the zone of node-b and node-d fails   web 2/2 → 0/2

Searched 343 states in 0.0 s: up to 2 events from {scale-down, zone-failure}, at most 1 failure, 4 nodes in 2 zones.

Smallest fix that holds for Deployment/web (162 states, no way left; 4 cheaper combinations did not help)
  - HorizontalPodAutoscaler/web: minReplicas: 3

    apiVersion: autoscaling/v2
    kind: HorizontalPodAutoscaler
    metadata:
      name: web
    spec:
      minReplicas: 3
```

`unlucky --help` lists all options. The exit code is 0 when nothing was found, 1 when something was found, 2 for
wrong input, 3 when the search stopped at its limit, and 4 when a replay went another way than the model.

In GitHub Actions, `--format github` writes annotations on the lines of the manifests:

```yaml
- run: npx github:JustinRaver/unlucky --format github ./k8s
```

The same engine runs in a browser: `import { check, parseManifests, defaultNodes } from 'unlucky'`.

## Measurements

Comparison with a real control plane, Kubernetes v1.36.1, `npm run conformance -- --cases 1200`: 1,200 random
cases, 5,951 settled states compared, 1,187 cases agree, 9 show a known difference, 0 another one, and 4 are too
large to compare. See [docs/MODEL.md](docs/MODEL.md#comparison-with-a-real-control-plane).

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
- [scenarios/](scenarios): 16 known ways to lose a service, each with a repaired version

## Development

```sh
npm install
npm test                 # unit tests and scenarios
npm run conformance      # random cases against a real control plane, needs Docker
npm run bench
```

MIT licence.
