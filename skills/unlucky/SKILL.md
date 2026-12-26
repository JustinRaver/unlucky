---
name: unlucky
description: Finds the shortest chain of ordinary events (a rollout, a drained node, a machine that dies, an autoscaler that scales down) that takes a Kubernetes service down, from the manifests alone and without a cluster, and looks for the smallest fix. Use it after writing or changing a Deployment, StatefulSet, DaemonSet, PodDisruptionBudget, HorizontalPodAutoscaler, ResourceQuota or a scheduling rule, also in Helm charts and kustomize overlays, and for questions like "does this survive a node upgrade?"
license: MIT
compatibility: Node.js 20 or newer. Docker is needed only for `replay`.
---

# Check Kubernetes manifests with unlucky

unlucky searches all orders of a few events on a model of the Kubernetes controllers. Reading the manifests is not enough:
most of these outages come from several objects together, each of which looks right by itself.

## 1. Get unlucky

It is one file. If `unlucky.mjs` is not there, ask the user whether you may download it:

```sh
curl -LO https://github.com/JustinRaver/unlucky/releases/latest/download/unlucky.mjs
```

## 2. Describe the cluster

The answer depends on the nodes. Without options there are 3 nodes in 3 zones with unlimited room. Look for the real
numbers (Terraform, a node pool, the documentation, or ask), and give them:

```sh
node unlucky.mjs --nodes 6 --zones 3 --cpu 4 --memory 16Gi k8s/
helm template ./chart | node unlucky.mjs --nodes 6 --zones 3 -
```

`--from-context` reads the nodes and objects of the current cluster. It changes nothing, but use it only if the user
agrees. `--min web=2` when one ready pod is not enough for the service.

Two events in any combination are searched by default, and one of them may be a failure, also of a whole zone. Ask what
the user asks: "a node upgrade, and one machine may fail" is `--allow drain,node-failure`; `--budget 3` allows three
events.

## 3. Read the result

- Exit code 0: nothing found. 1: found something. 2: wrong input. 3: stopped at the limit; try `--max-seconds 300` or
  fewer nodes, and do not call that a pass.
- The numbered lines are the events. `[web 2/2 → 1/2]` are ready pods and wanted pods before and after a step.
- `~` marks a way that needs a placement which the scheduler allows but seldom prefers. It does not change the exit code.
  With `--any-placement` such ways count like all others; use it to check a repair.
- The last lines of the output say what was searched: how many events, and which. Repeat these bounds when you
  report. "Holds" means "within these bounds".
- Notes name fields that the model does not know.

## 4. Fix it

```sh
node unlucky.mjs fix --nodes 6 --zones 3 k8s/
```

This proposes the smallest change that it knows and searches again with it. Look at the change before you use it: more
replicas cost money, and only the owner knows whether the program can run more than once. Put the change into the source
(the chart, the overlay), not into rendered output. Then run the first command again.

When the output has a part "By hand, in this order", one `kubectl apply` would get stuck. Give the user these steps, too.

## 5. Check the step from the old to the new manifests

Manifests that hold can still be impossible to roll out, because the old pods keep the new ones away. When the service
runs already, check your change against the version that runs:

```sh
git show main:k8s/web.yaml | node unlucky.mjs --nodes 6 --zones 3 --before - k8s/web.yaml
```

`--before` takes a file, a folder or `-`. `fix` and `replay` know it as well.

`node unlucky.mjs replay …` repeats a finding on a real control plane in Docker (an image of about 600 MB; ask first).
Use it when somebody doubts a finding.

## In CI

`uses: JustinRaver/unlucky@v1` with `paths` and `args`. With `before` (a second checkout of the base branch) a pull
request checks its change. `--json … > unlucky-baseline.json` and `--baseline` accept what is there today.
