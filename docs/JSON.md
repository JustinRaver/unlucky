# JSON output

`unlucky --json` prints one object to standard output. `version` changes when a field is removed or changes its
meaning; new fields can appear at any time. The types are in
[`src/report/types.ts`](../src/report/types.ts), and `import { check } from 'unlucky'` returns the same object.

| Field            | Meaning                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `version`        | `1`                                                                                                                             |
| `verdict`        | `holds`: nothing found that counts (exit code 0); `broken`: found something (1); `unfinished`: stopped at the limit (3)         |
| `checked[]`      | the services, and the workloads without one, that the search checked: `kind`, `namespace`, `name`, `source`, `line`, `minReady` |
| `findings[]`     | what can go wrong, fewest events first                                                                                          |
| `fixes[]`        | only with `unlucky fix`                                                                                                         |
| `bounds`         | what the search covered                                                                                                         |
| `covered`        | the same in one sentence                                                                                                        |
| `unfinished[]`   | what the limits left open: `workloads`, and `part` (`search`, `shared-room`, `unlikely-placements` or `blocked-drains`)         |
| `notes[]`        | fields and kinds in the input that the model leaves out: `object`, `namespace`, `path`, `reason`, `source`                      |
| `skippedKinds[]` | kinds that cannot change availability in the model, with their `count`                                                          |
| `skippedFiles[]` | files in the folders without a Kubernetes object                                                                                |

## A finding

| Field               | Meaning                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `kind`              | `outage`, `stuck-drain`, `stuck-rollout`, `stuck-workload` or `cannot-start`                                           |
| `object`            | `kind`, `namespace`, `name`, and the `source` file and `line` where it is defined                                      |
| `title`             | the object as `Kind/name`, or `Kind/namespace/name` when several namespaces have the name                              |
| `ready`, `minReady` | for an outage: ready pods at the end, and the minimum that was asked for                                               |
| `node`              | for a stuck drain: the node                                                                                            |
| `events`            | number of events on the way; the other steps follow by themselves                                                      |
| `onePod`            | the workload has one pod only, so one event is enough whatever the manifests say                                       |
| `unlikely`          | `null`, or why the way needs a placement that the scheduler avoids; such a finding does not count                      |
| `known`             | the baseline has the same finding; it does not count                                                                   |
| `trace`             | the way                                                                                                                |
| `likely`            | the shortest way on which the scheduler always takes a node that it likes best, if it is another one                   |
| `why[]`             | sentences that explain why the end is what it is; each one stands there once, with the number of pods that it is about |

`trace` and `likely` have these fields:

| Field               | Meaning                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `start[]`           | where the pods run at first: `workload`, `node`, number of `pods`                                     |
| `unlikelyPlacement` | the way needs a node that the default scores do not prefer                                            |
| `confirmed`         | `false` when a shortcut of the search found the way, and the limits did not allow to check it without |
| `steps[]`           | `step` (its kind), `event` (counts for the budget), `text`, `effects[]`                               |

An effect is a service whose number of ready pods changes: `service`, `before`, `wantedBefore`, `after`,
`wantedAfter`.

Kinds of steps that are events: `rollout`, `bad-rollout`, `drain`, `node-failure`, `zone-failure`, `crash`,
`scale-down`, `scale-up`. A check with `--before` begins with the step `apply`, which is no event: the new manifests
replace the old ones. The other steps are `revert`, `sync-deployment`, `delete-pods`, `create-pods`,
`sync-stateful-set`, `sync-daemon-set`, `schedule`, `preempt`, `sync-budget`, `pod-started`, `pod-ready`,
`pod-available`, `pod-gone`, `evict`, `drain-done`, `node-detected`, `taint-eviction`, `node-back` and
`autoscaler-restores`.

## A fix

| Field          | Meaning                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `workloads[]`  | the workloads that the fix is for                                                                               |
| `needs[]`      | other workloads that can still break these until they are fixed, too, for example with a drain that never ends  |
| `sharedRoom[]` | with the fix the pods of these workloads can compete for room, and a search of all of them together did not end |
| `changes[]`    | what changes, in words; `null` when no combination of changes holds                                             |
| `patch`        | strategic merge patches in YAML, one document for each object; empty when a patch would do harm on its way      |
| `steps[]`      | what to do by hand, in this order, for changes that are no patch                                                |
| `rollouts[]`   | workloads that the fix makes roll out; the search covered these rollouts, too                                   |
| `onlyLikely`   | with the fix there are still ways, but only unlikely ones                                                       |
| `complete`     | `false` when the limit ended the search for a fix                                                               |
| `tried`        | how many cheaper combinations were searched and failed                                                          |
| `states`       | size of the search that found no way with the fix                                                               |

## Bounds

`states` and `transitions` that the search visited, `seconds`, `complete`, and every option with an influence:
`maxStates`, `maxSeconds`, `budget`, `failureBudget`, `events`, `parallelDrains`, `races`, `nodesReturn`, `drainedNodes`
(`return`, `stay` or `leave`), `placement` (`likely-first`, `likely` or `any`), `nodes`, `zones`, `nodeSize`,
`inventedNodes`, `startsWithChange` (with `--before`), and `groups` (workloads that cannot influence each other are
searched alone). The minimum of ready pods is in `checked[]`.
