# What the model does, and what it does not

unlucky does not run your workloads. It searches all orders of events on a model of the Kubernetes controllers.
This page says what is in that model, so that you know what "no way found" is worth. The rules follow the
sources of Kubernetes v1.36.1, and [`conformance/`](../conformance) compares the model with that version.

## A state

A state holds, for each node, whether it is cordoned, draining, down, and known to be down; for each workload,
the wanted size, the newest version and the size of each ReplicaSet; and for each pod its version, its node and
its phase: waiting for a node, on a node but not ready, ready, available, unready after it was ready, or
stopping. Times are left out. Everything that takes time can take any time, so any order is possible that the
controllers allow.

## Events

| Event                    | What happens                                                           | Default |
| ------------------------ | ---------------------------------------------------------------------- | ------- |
| `rollout`                | a new version of a workload that works                                 | yes     |
| `bad-rollout`            | a new version whose pods never get ready; a revert may follow for free | no      |
| `drain`                  | `kubectl drain --ignore-daemonsets --force`: cordon, then evictions    | yes     |
| `node-failure`           | a machine stops without a word                                         | yes     |
| `zone-failure`           | all machines of a zone stop                                            | yes     |
| `crash`                  | the containers of one pod stop and start again                         | yes     |
| `scale-down`, `scale-up` | the HorizontalPodAutoscaler picks another size within its limits       | down    |

The default budget is 2 events, of which 1 may be a failure. The rest follows by itself and is free: a pod gets
ready, a controller acts, a node is marked as unreachable, a failed or drained node comes back, an autoscaler
raises a size again.

## Rules

| Part                    | Modelled                                                                                                                                                                                       | Source                                                                                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment              | rounding of `maxSurge` and `maxUnavailable`, clean-up of unhealthy old pods, proportional scaling, `Recreate`, `paused`, `minReadySeconds`                                                     | [deployment](https://github.com/kubernetes/kubernetes/tree/v1.36.1/pkg/controller/deployment)                                                                                                                                     |
| ReplicaSet              | creation, order of deletion (unscheduled, pending, unready, crowded nodes); ties leave every choice open                                                                                       | [replica_set.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/replicaset/replica_set.go), [controller_utils.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/controller_utils.go) |
| StatefulSet             | ordered and parallel, `partition`, `OnDelete`, update from the highest ordinal, stuck on a broken version                                                                                      | [stateful_set_control.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_set_control.go)                                                                                               |
| DaemonSet               | one pod per fitting node, automatic tolerations, `maxUnavailable`, `OnDelete`                                                                                                                  | [update.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/update.go)                                                                                                                                |
| Scheduler, filters      | requests, taints, node selector, required node affinity, pod affinity and anti-affinity, hard topology spread with `minDomains`, `nodeAffinityPolicy`, `nodeTaintsPolicy` and `matchLabelKeys` | [plugins](https://github.com/kubernetes/kubernetes/tree/v1.36.1/pkg/scheduler/framework/plugins)                                                                                                                                  |
| Scheduler, scores       | only to say whether a placement is a likely one, and for `--likely`                                                                                                                            | [default_plugins.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/apis/config/v1/default_plugins.go)                                                                                                       |
| Preemption              | victims by priority, budgets as best effort, `preemptionPolicy`                                                                                                                                | [default_preemption.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/plugins/defaultpreemption/default_preemption.go)                                                                            |
| PodDisruptionBudget     | `minAvailable`, `maxUnavailable`, both policies for unhealthy pods, more than one budget for a pod                                                                                             | [disruption.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/disruption/disruption.go), [eviction.go](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/registry/core/pod/storage/eviction.go)    |
| Node failure            | pods get unready, then leave after their toleration; a StatefulSet does not replace a pod until the node is back                                                                               | [nodes](https://kubernetes.io/docs/concepts/architecture/nodes/#node-controller)                                                                                                                                                  |
| ResourceQuota           | number of pods, requests of cpu and memory                                                                                                                                                     | [quotas](https://kubernetes.io/docs/concepts/policy/resource-quotas/)                                                                                                                                                             |
| HorizontalPodAutoscaler | any size between `minReplicas` and `maxReplicas`; a rollout resets the size when the manifest has `replicas`                                                                                   | [HPA](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/)                                                                                                                                                 |
| Service                 | ready pods that match the selector, on machines that run                                                                                                                                       | [EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)                                                                                                                                        |

The scheduler may take any node that passes the filters, because scores depend on things that manifests do not
show. When a way needs a node that the default scores do not prefer, the output says so and also prints the
shortest way without such a choice, if there is one.

## What "no way found" means

- An outage is a state in which a service has fewer ready pods than the minimum (1, or `--min`).
- "Stuck for ever" is a state from which **no** order of the free steps leads to a finished drain or rollout.
  People can still repair it: delete a pod, change the manifest, add a node.
- The claim holds for the given events, budget and cluster, and only if the search was complete. The output
  always prints these bounds. Exit code 3 means that the search stopped at its limit.

## How the search gets small

- Groups of workloads that cannot influence each other are searched alone.
- States that differ only in the names of equal nodes or in revision numbers count as one.
- Controllers act before the scheduler, unless `--races` is on.
- When no rule tells the nodes of a zone apart, one node stands for all that no event has touched. This keeps
  every behaviour and can add one, so each way is repeated on the full cluster before it is printed.

## What is not modelled

unlucky prints a note for each field in your manifests that it does not know. By design it leaves out:

- Jobs, CronJobs, ReplicationControllers, Argo Rollouts, KEDA, the VerticalPodAutoscaler and LimitRanges;
- volumes: a pod may move to any node;
- host ports, dynamic resource allocation, scheduling gates, other schedulers;
- a surge of a DaemonSet (`rollingUpdate.maxSurge`);
- failures of the control plane, networks between nodes, and load: a service with one ready pod counts as up
  even if one pod cannot carry the traffic. Use `--min` for that;
- the time between two actions of controllers, unless `--races` is on. With it, the eviction API may see a
  budget that is some milliseconds old;
- the map `disruptedPods` in the status of a budget: an eviction and the deletion are one step;
- the pause of the node controller when it loses many nodes at once. If all nodes of a cluster are gone, or if
  in a small cluster at least 3 nodes and 55 % of a zone are gone but not all, Kubernetes stops to evict pods.
  The model evicts them anyway.

## Comparison with a real control plane

`node conformance/run.ts` makes random clusters, workloads and events from a seed, runs them on the real API
server, controller manager and scheduler through [kwok](https://kwok.sigs.k8s.io), waits after every event until
the control plane is idle, and checks that the real state is one of those that the model allows.

Result of `node conformance/run.ts --from 1 --cases 1200` on Kubernetes v1.36.1:

|                                                              |       |
| ------------------------------------------------------------ | ----: |
| Random cases                                                 | 1,200 |
| Settled states compared                                      | 5,951 |
| Cases that agree                                             | 1,187 |
| ... of these also without `--races`, the default of a search | 1,161 |
| Cases with a known difference, see below                     |     9 |
| Cases with another difference                                |     0 |
| Cases too large to follow all states                         |     4 |

These seeds also served to find and fix mistakes in the model. When the seeds 401 to 800 ran for the first time,
3 of 398 cases differed: two were mistakes that are fixed now, one was a known difference. The comparison checks
where the controllers come to rest, not the states between, and the cases are small: 2 to 4 nodes and 4 events.

### Known differences

- **The scheduler can overlook that a pod fits.** The plugin for pod affinity ignores the deletion of a pod
  when a waiting pod with affinity to its own label becomes the first of its group. The pod waits until the
  scheduler looks at all waiting pods again, which it does after 5 minutes. The model schedules it at once. The
  comparison makes this pause short, looks again, and counts these cases.
- **The status of a second budget for the same pod is out of date.** A change of a pod wakes up only one of its
  budgets. The comparison leaves out the status of such budgets; the eviction API refuses these pods anyway.
- **A budget does not notice a new size without new pods.** The disruption controller watches pods, not the size
  of a workload. When a new size changes no pod at once, for example because a quota refuses the new pods or
  because the pod that has to go is already stopping on a dead node, the status stays as it was.
- **A quota can let in one pod too many.** The quota controller adds up the pods in its cache. When that misses
  a pod that has just been created, it writes a usage that is too low
  ([source](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/resourcequota/resource_quota_controller.go)).
  The comparison makes this more frequent, because it recalculates quotas every 3 seconds.
- **A StatefulSet can replace a pod twice in one rollout.** Its controller deletes pods by name, without their
  UID ([source](https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_pod_control.go)).
  When its cache still shows the old pod, it deletes the new one that has just taken the name. The model replaces
  each pod once, also with `--races`.
- **`nodeAffinityPolicy: Ignore` is not part of the comparison**, because the cases share a cluster and the
  scheduler would see the nodes of the others. Unit tests cover it.
- **Quotas count a stopping pod on a dead node for up to 5 minutes longer.** The comparison makes the pause of
  the quota controller short.
- **After a refusal by a quota, a controller waits twice as long for each new try, up to 1000 seconds.** The
  comparison touches the object, which makes the controller try at once.

### Replay

`unlucky replay` starts a control plane with the nodes of the model and repeats the story step by step. It opens
each step when its turn comes: a scheduling gate holds a pod back until the story places it, a strongly weighted
preference picks the node among those that the real filters allow, and the deletion cost picks the victims among
pods that are equal. At each point where the controllers are at rest it compares the whole state.

It cannot force the order of two controllers that act at the same moment, a budget that is out of date
(`--races`), or a tie between victims of a preemption, which the scheduler breaks by start time. The autoscaler
does not run: the replay writes the sizes itself. kwok has no containers, so "ready" is a mark on the pod.
