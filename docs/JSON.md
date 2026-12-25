# JSON output

`unlucky --json` prints one object to standard output. `version` changes when a field is removed or changes its
meaning; new fields can appear at any time. The types are in
[`src/report/types.ts`](../src/report/types.ts), and `import { check } from 'unlucky'` returns the same object.

| Field            | Meaning                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `version`        | `1`                                                                                                         |
| `verdict`        | `holds`: nothing found (exit code 0); `broken`: found something (1); `unfinished`: stopped at the limit (3) |
| `findings[]`     | what can go wrong, fewest events first                                                                      |
| `fixes[]`        | only with `unlucky fix`                                                                                     |
| `bounds`         | what the search covered                                                                                     |
| `notes[]`        | fields and kinds in the input that the model leaves out: `object`, `path`, `reason`, `source`               |
| `skippedKinds[]` | kinds that cannot change availability in the model, with their `count`                                      |

## A finding

| Field               | Meaning                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `kind`              | `outage`, `stuck-drain`, `stuck-rollout`, `stuck-workload` or `cannot-start`                         |
| `object`            | `kind`, `namespace`, `name`, and the `source` file and `line` where it is defined                    |
| `ready`, `minReady` | for an outage: ready pods at the end, and the minimum that was asked for                             |
| `node`              | for a stuck drain: the node                                                                          |
| `events`            | number of events on the way; the other steps follow by themselves                                    |
| `trace`             | the way                                                                                              |
| `likely`            | the shortest way on which the scheduler always takes a node that it likes best, if it is another one |
| `why[]`             | sentences that explain why the end is what it is                                                     |

`trace` and `likely` have these fields:

| Field               | Meaning                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| `start[]`           | where the pods run at first: `workload`, `node`, number of `pods`                                |
| `unlikelyPlacement` | the way needs a node that the default scores do not prefer                                       |
| `confirmed`         | `false` when the way comes from the simplified cluster and could not be repeated on the full one |
| `steps[]`           | `step` (its kind), `event` (counts for the budget), `text`, `effects[]`                          |

An effect is a service whose number of ready pods changes: `service`, `before`, `wantedBefore`, `after`,
`wantedAfter`.

Kinds of steps that are events: `rollout`, `bad-rollout`, `drain`, `node-failure`, `zone-failure`, `crash`,
`scale-down`, `scale-up`. The other steps are `revert`, `sync-deployment`, `delete-pods`, `create-pods`, `sync-stateful-set`, `sync-daemon-set`, `schedule`, `preempt`, `sync-budget`, `pod-started`, `pod-ready`, `pod-available`, `pod-gone`, `evict`, `drain-done`, `node-detected`, `taint-eviction`, `node-back` and `autoscaler-restores`.

## A fix

| Field         | Meaning                                                             |
| ------------- | ------------------------------------------------------------------- |
| `workloads[]` | the workloads that the fix is for                                   |
| `changes[]`   | what changes, in words; `null` when no combination of changes holds |
| `patch`       | strategic merge patches in YAML                                     |
| `tried`       | how many cheaper combinations were searched and failed              |
| `states`      | size of the search that found no way with the fix                   |

## Bounds

`states` and `transitions` that the search visited, `seconds`, `complete`, `maxStates`, `budget`,
`failureBudget`, `events`, `races`, `nodes`, `zones` and `groups` (workloads that cannot influence each other are
searched alone).
