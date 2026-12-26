/** The few calls to the Kubernetes API that the replay needs, over the plain HTTP port of kwok. */

export interface Meta {
  name: string;
  namespace?: string;
  uid?: string;
  generation?: number;
  resourceVersion?: string;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  deletionGracePeriodSeconds?: number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: { kind: string; name: string; uid: string; controller?: boolean }[];
}

export interface KubeObject {
  apiVersion?: string;
  kind?: string;
  metadata: Meta;
  spec?: Record<string, unknown>;
  status?: Record<string, unknown>;
}

const PLURALS: Record<string, string> = {
  Deployment: '/apis/apps/v1/%/deployments',
  ReplicaSet: '/apis/apps/v1/%/replicasets',
  StatefulSet: '/apis/apps/v1/%/statefulsets',
  DaemonSet: '/apis/apps/v1/%/daemonsets',
  Event: '/api/v1/%/events',
  Pod: '/api/v1/%/pods',
  Service: '/api/v1/%/services',
  ResourceQuota: '/api/v1/%/resourcequotas',
  LimitRange: '/api/v1/%/limitranges',
  RuntimeClass: '/apis/node.k8s.io/v1/runtimeclasses',
  ServiceAccount: '/api/v1/%/serviceaccounts',
  EndpointSlice: '/apis/discovery.k8s.io/v1/%/endpointslices',
  PodDisruptionBudget: '/apis/policy/v1/%/poddisruptionbudgets',
  HorizontalPodAutoscaler: '/apis/autoscaling/v2/%/horizontalpodautoscalers',
  Namespace: '/api/v1/namespaces',
  Node: '/api/v1/nodes',
  PriorityClass: '/apis/scheduling.k8s.io/v1/priorityclasses',
  Stage: '/apis/kwok.x-k8s.io/v1alpha1/stages',
};

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Whether the API server refuses this Pod for good (403 for a quota, 422 for a limit). A controller would try again. */
export function isRefusedPod({ kind }: KubeObject, error: unknown): boolean {
  return kind === 'Pod' && error instanceof ApiError && [403, 422].includes(error.status);
}

export class KubeApi {
  readonly #base: string;

  constructor(base: string) {
    this.#base = base;
  }

  path(kind: string, namespace: string, name = ''): string {
    const pattern = PLURALS[kind];
    if (!pattern) throw new Error(`the replay does not know the kind ${kind}`);
    const collection = pattern.replace('/%', namespace ? `/namespaces/${namespace}` : '');
    return name ? `${collection}/${name}` : collection;
  }

  async list(kind: string, namespace = ''): Promise<KubeObject[]> {
    const { items } = (await this.request('GET', this.path(kind, namespace))) as { items: KubeObject[] };
    // The entries of a list come without their kind.
    return items.map((item) => ({ ...item, kind }));
  }

  create(object: KubeObject, namespace = ''): Promise<KubeObject> {
    return this.request('POST', this.path(object.kind!, namespace), object) as Promise<KubeObject>;
  }

  /** A strategic merge patch, like `kubectl patch`. */
  patch(kind: string, namespace: string, name: string, patch: object, subresource = ''): Promise<unknown> {
    const path = this.path(kind, namespace, name) + (subresource && `/${subresource}`);
    return this.request('PATCH', path, patch, 'application/strategic-merge-patch+json');
  }

  /** Unlike a merge it leaves nothing of the old spec. */
  replaceSpec(kind: string, namespace: string, name: string, value: object): Promise<unknown> {
    const patch = [{ op: 'replace', path: '/spec', value }];
    return this.request('PATCH', this.path(kind, namespace, name), patch, 'application/json-patch+json');
  }

  async find({ kind, metadata: { namespace = 'default', name } }: KubeObject): Promise<KubeObject | null> {
    try {
      return (await this.request('GET', this.path(kind!, namespace, name))) as KubeObject;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** A pod that is gone already is as good as one that this call deletes. */
  async deletePod({ metadata }: KubeObject, gracePeriodSeconds: number): Promise<void> {
    const path = this.path('Pod', metadata.namespace!, metadata.name);
    await this.request('DELETE', path, { gracePeriodSeconds }).catch((error: unknown) => {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    });
  }

  /** Returns the HTTP status: 201 when the pod may go, 429 and 500 when a budget is in the way, 404 when it is gone. */
  async evict(namespace: string, name: string): Promise<{ status: number; message: string }> {
    const eviction = { apiVersion: 'policy/v1', kind: 'Eviction', metadata: { name, namespace } };
    try {
      await this.request('POST', `${this.path('Pod', namespace, name)}/eviction`, eviction);
      return { status: 201, message: '' };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (![404, 429, 500].includes(error.status)) throw error;
      return { status: error.status, message: error.message };
    }
  }

  async request(method: string, path: string, body?: object, type = 'application/json'): Promise<unknown> {
    const response = await fetch(this.#base + path, {
      method,
      ...(body ? { body: JSON.stringify(body), headers: { 'content-type': type } } : {}),
    });
    const text = await response.text();
    if (response.ok) return JSON.parse(text);
    let message = text;
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? text;
    } catch {
      // The proxy answers with plain text when the API server does not respond.
    }
    throw new ApiError(response.status, `${method} ${path}: ${response.status} ${message}`);
  }
}
