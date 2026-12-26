# What the model does, and what it does not

unlucky does not run your workloads. Within its bounds it searches all orders of events on a model of the
Kubernetes controllers.
This page says what is in that model, so that you know what "no way found" is worth. The rules follow the
sources of Kubernetes v1.36.1, and [`conformance/`](../conformance) compares the model with that version.

## A state

A state holds, for each node, whether it is cordoned, draining, down, and known to be down; for each workload,
the wanted size, the newest version and the size of each ReplicaSet; and for each pod its version, its node and
its phase: waiting for a node, on a node but not ready, ready, available, unready after it was ready, or
stopping. Times are left out. Everything that takes time can take any time, so any order is possible that the
controllers allow.

## Events

| Event                    | What happens                                                                                           | Default |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | ------- |
| `rollout`                | a new version of a workload that works                                                                 | yes     |
| `bad-rollout`            | a new version whose pods never get ready; a revert may follow for free                                 | no      |
| `drain`                  | `kubectl drain --ignore-daemonsets --delete-emptydir-data --force`: cordon, list the pods, evict these | yes     |
| `node-failure`           | a machine stops without a word                                                                         | yes     |
| `zone-failure`           | all machines with the same zone label stop                                                             | yes     |
| `crash`                  | the containers of one pod stop and start again                                                         | yes     |
| `scale-down`, `scale-up` | the HorizontalPodAutoscaler picks another size within its limits                                       | down    |

The default budget is 2 events, of which 1 may be a failure. The rest follows by itself and is free: a pod gets
ready, a controller acts, a node is marked as unreachable, a failed or drained node comes back, an autoscaler
raises a size again. A machine that comes back first completes the deletions that waited for it, and then takes pods.
Machines that failed together come back together or one after the other, so the first one can get all pods that wait.

A drain waits only for the pods that were on the node when it began, as `kubectl drain` does. A pod that tolerates
the cordon and lands there later does not count.

Four options change what comes back:

- `--nodes-stay-down`: a machine that failed never returns. Its Node object stays, unreachable, so it still counts as
  a topology domain, and its pods stay in deletion for ever. The drain of this node itself would never end either;
  that is not reported.
- `--drained-nodes-leave`: somebody deletes the Node object after the drain. The node is no topology domain any more,
  and the pods of DaemonSets on it are gone.
- `--drained-nodes-stay-cordoned`: the node stays, but takes no pods.
- `--drains <n>`: so many nodes can be in a drain at the same time.

## Rules

| Part                    | Modelled                                                                                                                                                                                       | Source                                                                                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment              | rounding of `maxSurge` and `maxUnavailable`, clean-up of unhealthy old pods, proportional scaling, `Recreate`, `paused`, `minReadySeconds`                                                     | [deployment](https://github.com/kubernetes/kubernetes/tree/v1.36.1/pkg/controller/deployment)                                                                                                                                     |
| ReplicaSet              | creation, order of deletion (unscheduled, pending, unready, crowded nodes); ties leave every choice open                                                                                       | [replica_set.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/replicaset/replica_set.go), [controller_utils.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/controller_utils.go) |
| StatefulSet             | ordered and parallel, `partition`, `OnDelete` (a pod gets the new version when something else replaces it), update from the highest ordinal, stuck on a broken version                         | [stateful_set_control.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_set_control.go)                                                                                               |
| DaemonSet               | one pod per fitting node, automatic tolerations, `maxUnavailable`, `OnDelete`; pods leave a node at once that the newest version does not fit                                                  | [update.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/update.go)                                                                                                                                |
| Scheduler, filters      | requests, taints, node selector, required node affinity, pod affinity and anti-affinity, hard topology spread with `minDomains`, `nodeAffinityPolicy`, `nodeTaintsPolicy` and `matchLabelKeys` | [plugins](https://github.com/kubernetes/kubernetes/tree/v1.36.1/pkg/scheduler/framework/plugins)                                                                                                                                  |
| Scheduler, scores       | only to say whether a placement is a likely one, and for `--likely`                                                                                                                            | [default_plugins.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/apis/config/v1/default_plugins.go)                                                                                                       |
| Preemption              | victims by priority, budgets as best effort, `preemptionPolicy`                                                                                                                                | [default_preemption.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/plugins/defaultpreemption/default_preemption.go)                                                                            |
| PodDisruptionBudget     | `minAvailable`, `maxUnavailable`, both policies for unhealthy pods, more than one budget for a pod                                                                                             | [disruption.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/disruption/disruption.go), [eviction.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/registry/core/pod/storage/eviction.go)    |
| Node failure            | pods get unready, then leave after their toleration; a StatefulSet does not replace a pod until the node is back                                                                               | [nodes](https://kubernetes.io/docs/concepts/architecture/nodes/#node-controller)                                                                                                                                                  |
| ResourceQuota           | number of pods, requests and limits; every container needs a value for what the quota limits, and `0` is one                                                                                   | [quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)                                                                                                                                                             |
| LimitRange              | `default` and `defaultRequest` of containers; pods outside of `min`, `max` or `maxLimitRequestRatio` are rejected                                                                              | [admission.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/plugin/pkg/admission/limitranger/admission.go)                                                                                                               |
| HorizontalPodAutoscaler | any size between `minReplicas` and `maxReplicas`; `selectPolicy: Disabled` for each direction, but not the speed limits; a rollout resets the size when the manifest has `replicas`            | [HPA](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/)                                                                                                                                                 |
| Service                 | ready pods that match the selector, on machines that run                                                                                                                                       | [EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)                                                                                                                                        |

The scheduler may take any node that passes the filters, because scores depend on things that manifests do not
show. The search first lets it take only nodes that its default scores like best. Where that finds nothing, a second
search tries every other node, too, and marks what it finds with `~` as unlikely. `--any-placement` makes these ways
count, and `--likely` leaves them out. The scores see only the pods of the group of workloads that is searched.

A workload that no Service selects counts as a service of its own. With invented nodes nobody can say whether your
cluster has a label such as `disktype=ssd`, so node selectors and required node affinities count as fulfilled, and a
note names them. With `--cluster` or `--from-context` they are judged exactly.

A pod with `spec.nodeName` ignores cordons and the rules of the scheduler. When its node is dead or full, the model
lets it wait, where Kubernetes would create and reject it again and again. A paused Deployment counts as one that ran
before somebody paused it.

## A change of the manifests

With `--before` a cluster runs the old manifests, in every state in which it can have come to rest, also with pods that
wait for a node. Then the new manifests replace the old ones. That is one moment and no event, so the budget of events
is the same as without a change, and the search goes on from there.

- **Pod template.** Another template makes a new version, and the pods that run keep the old requests, rules,
  tolerations, labels and priority until they are replaced. The texts of the templates are compared, so a new image or
  another variable counts as well, and so does another way to write the same thing. With `OnDelete` or `paused` no
  rollout starts. A ReplicaSet and a DaemonSet with `maxSurge` keep the old template, with a note.
- **Replicas.** The number in the new manifest counts, also when an autoscaler had set another one. Without the field
  the number stays as it is, unless the old manifest had it: then `kubectl apply` removes it, and the default is 1
  ([source](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/#migrating-deployments-and-statefulsets-to-horizontal-autoscaling)).
- **Strategy, budgets, services, quotas and autoscalers** count in their new form from this moment on.
- **An object that only the new manifests have** appears. A Service that has no ready pods before the change and right
  after it is not checked, because nothing took it down; a note says so.
- **An object that only the old manifests have** goes away together with its pods, as with `helm upgrade` or
  `kubectl apply --prune`, and a note says so: a plain `kubectl apply` keeps it. A new name is a new object, not a
  rollout. As long as a pod of a deleted workload exists, a budget that counts replicas allows nothing.
- **What the API server refuses is an error**: another `selector`, `serviceName`, `volumeClaimTemplates` or
  `podManagementPolicy`, any change of a Pod, and another value of a PriorityClass.
- When the defaults of a LimitRange change, but not the template, a note says that the model gives the new ones to all
  pods; in Kubernetes the pods that run keep the old ones.

`unlucky fix` applies each fix in this way to the manifests that you gave, without any other event. When that gets stuck
or takes a service down, it tries the template first and the number of replicas after the rollout, and prints
these two steps.

## What "no way found" means

- An outage is a state in which a service has fewer ready pods than the minimum (1, or `--min`).
- A check with `--before` begins with what the old manifests can lead to in an empty cluster. Some pods may wait there;
  an ordered StatefulSet then has no pod after the first one that waits.
- "Stuck for ever" is a state from which **no** order of the free steps leads to a finished drain or rollout.
  People can still repair it: delete a pod, change the manifest, add a node. The search takes shortcuts, for example
  only the nodes that the scheduler likes best, so it proves this last state again without any of them.
- The claim holds for the given events, budget and cluster, and only if the search was complete. The output
  always prints these bounds. Exit code 3 means that the search stopped at its limit.

## How the search gets small

- Groups of workloads that cannot influence each other are searched alone. They do when they share a service, a budget
  or a quota, when a rule of one looks at the pods of the other, or when they can take each other's room.
- Limited nodes do not put everything into one group. For each pod there is an upper bound for what all others can
  ever have on a node, also during rollouts and after failures. If that bound always leaves the pod a node, the others
  cannot make it wait. The argument is in [`src/model/capacity.ts`](../src/model/capacity.ts).
- One influence stays between groups: a drain that a pod of one group blocks for ever keeps the node closed for the
  others. Where that can matter, both groups get a search together. With `--drains 2` or more, two drains can also wait
  for each other because of two groups, so the groups that can take part in this are searched together, too, also when
  one of them blocks its drain only because the other node never opens again.
- States that differ only in the names of equal nodes or in revision numbers count as one.
- Controllers act before the scheduler, unless `--races` is on.
- When no rule tells the nodes of a zone apart, one node stands for all that no event has touched. This keeps
  every behaviour and can add one, so each way is repeated on the full cluster before it is printed. A zone failure
  always takes every node of the real zone.

`node bench/shortcuts.ts` compares both shortcuts with one search of everything on the full cluster, for random
manifests on random clusters. The [README](../README.md#how-it-is-checked) has the numbers of the public run. Earlier
runs found errors, among them a third group that loses its node because two others hold up two drains; each one has a
test now.

## What is not modelled

unlucky prints a note for each field in your manifests that it does not know. By design it leaves out:

- Jobs, CronJobs, ReplicationControllers, Argo Rollouts, KEDA, and the VerticalPodAutoscaler;
- volumes: a pod may move to any node;
- host ports, dynamic resource allocation, scheduling gates, other schedulers;
- rollouts of a DaemonSet with `rollingUpdate.maxSurge`, which get a note;
- failures of the control plane, networks between nodes, and load: a service with one ready pod counts as up
  even if one pod cannot carry the traffic. Use `--min` for that;
- the time between two actions of controllers, unless `--races` is on. With it, the eviction API may see a
  budget that is some milliseconds old, and machines that fail together can be noticed one after the other;
- the time between two deletions of the same controller; see the known differences below;
- the moment in which a machine comes back: the node is ready and its old pods are gone in one step, so no new pod is
  placed in between;
- the map `disruptedPods` in the status of a budget: an eviction and the deletion are one step;
- the pause of the node controller when it loses a large part of a zone: if in a small cluster at least 3 nodes and
  55 % of a zone are gone but not all, Kubernetes stops to evict pods. The model evicts them anyway. That needs
  three failures of single nodes, so `--failures 3`. The pause when no node at all is ready is modelled. The comparison
  below switches the first pause off, because its cases share a cluster, and so does the replay;
- the pace of the node controller: it gives up one dead node of a zone every 10 seconds, the model all at once. The
  comparison and the replay raise this rate.

## Comparison with a real control plane

`node conformance/run.ts` makes random clusters, workloads and events from a seed, runs them on the real API
server, controller manager and scheduler through [kwok](https://kwok.sigs.k8s.io), waits after every event until
the control plane is idle, and checks that the real state is one of those that the model allows.

About a quarter of the cases begin with a change of their manifests, in one step: other requests, anti-affinity, spread,
node selector or tolerations in the pod template, another number of replicas, another strategy or another budget. All
later events follow on top of it. Objects that come or go with a change are not in these random cases; unit tests cover
them.

The last public run ([51870840344](https://github.com/JustinRaver/unlucky/actions/runs/51870840344)) compared 1,500
cases that were not used before, 294 of them with another pod template and 73 with other changes. Of 7,732 settled
states none was impossible in the model. 13 cases show one of the differences below: 11 an old budget status, 1 a quota
that let in too many pods, and 1 a pod that was placed between two deletions. 19 cases were too large to list every
state that the model allows.

### Known differences

The comparison counts a case here only when everything that the difference cannot cause is the same as in the model.

- **The scheduler can overlook that a pod fits.** The plugin for pod affinity ignores the deletion of a pod
  when a waiting pod with affinity to its own label becomes the first of its group. The pod waits until the
  scheduler looks at all waiting pods again, which it does after 5 minutes. The model schedules it at once. The
  comparison makes this pause short, looks again, and counts these cases.
- **The status of a second budget for the same pod is out of date.** A change of a pod wakes up only one of its
  budgets. The comparison leaves out the status of such budgets; the eviction API refuses these pods anyway.
- **A budget does not notice a new size without new pods.** The disruption controller watches pods, not the size
  of a workload. When a new size changes no pod at once, for example because a quota refuses the new pods or
  because the pod that has to go is already stopping on a dead node, the status stays as it was until one of its pods
  changes ([source](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/disruption/disruption.go)).
  The model counts again at once. This matters in both directions:
  - after a smaller size the old status can still refuse an eviction, so a drain waits that goes on in the model;
  - after a larger size **the old status can still allow an eviction that the new size forbids, so unlucky can miss an
    outage there**.

  unlucky prints a note for each budget with a percentage or `maxUnavailable` when a quota has no room for all pods at
  the largest sizes. The comparison repeats the event in the model with a budget that sleeps until a pod changes, and
  accepts exactly those states.

- **A quota can let in one pod too many.** The quota controller adds up the pods in its cache. When that misses a pod
  that has just been created, it writes a usage that is too low
  ([source](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/resourcequota/resource_quota_controller.go)).
  The comparison makes this more frequent, because it recalculates quotas every 3 seconds.
- **A StatefulSet can replace a pod twice in one rollout.** Its controller deletes pods by name, without their UID
  ([source](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_pod_control.go)).
  When its cache still shows the old pod, it deletes the new one that has just taken the name. The model replaces each
  pod once, also with `--races`.
- **The scheduler can put a pod on a dead node that has just got its taint.** The eviction controller and the scheduler
  have caches of their own. A pod that tolerates `node.kubernetes.io/unreachable` for 0 seconds is deleted and replaced
  at once, and when the scheduler does not know the taint yet, the new pod goes to the same dead node, and so on. The
  comparison accepts only pods that are younger than the taint of their node.
- **A new pod can take a place between two deletions.** When a controller deletes several pods, the model marks all of
  them in one step. Kubernetes deletes them one after the other, and the scheduler can place a new pod in between. A
  stopping pod does not count in a topology spread, so a node can be allowed after the first deletion and forbidden
  after the second. This happens after the failure of a machine, and also with a smaller size and with a rollout that
  removes several pods at once. The eviction API takes one pod at a time, so a drain does not have this difference.
  - Kubernetes can place a pod that waits in the model, and can put more pods on one node than the model does;
  - such a pod can take the room that another workload needs, or the node with all these pods can fail next, so
    **unlucky can miss an outage there**, also with `--races`. An experiment let the model delete pods one by one, after
    the failure of a machine and in rollouts and scale-downs of Deployments, ReplicaSets and DaemonSets. It found
    no further outage in some 9,000 random clusters.

  The comparison repeats the event in the model with single deletions, with all other steps in between, and accepts
  exactly those states.

- **A quota can have room before the controller notices that its pod is gone.** Quotas and workloads have controllers
  with caches of their own. While a parallel StatefulSet still sees the stopped pod 0, it can fill the room of the quota
  with pod 2; the model creates pod 0 again. The number of pods is the same, but not which ones. A search looks at
  the number of ready pods, so the difference matters only when a constraint treats the pods differently, for example
  after a rollout with a partition. unlucky does not explore this, also not with `--races`.
- **A Deployment can count a lost pod as available.** Its controller takes the number of available pods from the
  status of its ReplicaSets, and that can be some milliseconds old. A rollout then shrinks another ReplicaSet
  than in the model, or shrinks one too early. Usually that is the same as a rollout that acts just before the pod is
  lost, and `--races` explores that. It is not when the size changes in between, for example when a rollout sets the
  size from the manifest and an autoscaler raises it again: **unlucky can miss an outage there**.

  For both, the comparison repeats the event in the model with this delay and accepts exactly those states. It also
  compares the size of each ReplicaSet, because a rollout that took another way may show it only at a later event.

- **`nodeAffinityPolicy: Ignore` is not part of the comparison**, because the cases share a cluster and the
  scheduler would see the nodes of the others. Unit tests cover it.
- **Quotas count a stopping pod on a dead node for up to 5 minutes longer.** The comparison makes the pause of
  the quota controller short.
- **After a refusal by a quota, a controller waits twice as long for each new try, up to 1000 seconds.** The
  comparison touches the object, which makes the controller try at once.

### Replay

`unlucky replay` starts a control plane with the nodes of the model and repeats the story step by step. This control
plane is [kwok](https://kwok.sigs.k8s.io): the real etcd, API server, scheduler and controller manager, but no machines
and no containers. "Ready" is a mark on the pod.

The replay steers what the story leaves to chance. A scheduling gate holds a pod back until the story places it, a
strongly weighted preference picks the node among those that the real filters allow, and the deletion cost picks the
victims among pods that are equal. For a preemption the victims of the story get the latest start time. The replay
also does the evictions of `kubectl drain` and writes the sizes of the autoscaler itself. At each point where the
controllers are at rest it compares the whole state, and at the end it counts the ready endpoints, or opens every gate
and checks that the drain or the rollout is still stuck.

It cannot force the order of two controllers that act at the same moment, or a budget that is out of date (`--races`).
In three more cases it says that it cannot repeat the story, and does not count that as a difference:

- a quota has room for only some of the pods that several controllers or several ReplicaSets of one Deployment want at
  the same moment, and others got in than in the story;
- a rollout of a DaemonSet takes its pods in random order, and it took others than in the story;
- a `nodeName` points to a node that somebody deleted, so Kubernetes creates and deletes the pods for ever.

`node bench/replay.ts` does this for random manifests: the search finds the smallest chains, and one of them runs on the
real control plane. In the last public run, 293 of 293 chains could be repeated: 181 outages, 62 stuck workloads, 30
stuck rollouts and 20 stuck drains. The chains contain 92 failures of machines and 82 of zones, 78 changes of manifests,
66 drains, 21 crashes, 19 broken releases, 12 rollouts and 4 scale-ups.
