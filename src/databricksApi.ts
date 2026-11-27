import { randomUUID } from 'node:crypto';
import { redact } from './redact';
import { ExpiringToken, parseTimestamp } from './tokenCache';

export type FetchFn = typeof fetch;

export class DatabricksApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode: string | undefined,
    readonly path: string,
  ) {
    super(message);
    this.name = 'DatabricksApiError';
  }
}

export interface Identity {
  userName: string;
  displayName?: string;
  id?: string;
  isServicePrincipal: boolean;
}

export interface EndpointInfo {
  name: string;
  host?: string;
  readOnlyHost?: string;
  state?: string;
  type?: string;
}

export interface ProjectInfo {
  name: string;
  displayName?: string;
}

export interface BranchInfo {
  name: string;
  isDefault: boolean;
  state?: string;
}

export interface InstanceInfo {
  name: string;
  host?: string;
  state?: string;
}

const ENDPOINT_NAME = /^projects\/[^/\s]+\/branches\/[^/\s]+\/endpoints\/[^/\s]+$/;
const SP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEndpointName(value: string): boolean {
  return ENDPOINT_NAME.test(value.trim());
}

function resourcePath(name: string): string {
  return name
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** Small REST client for the few Databricks workspace APIs this extension needs. */
export class DatabricksApi {
  constructor(
    readonly host: string,
    private readonly getToken: () => Promise<string>,
    private readonly fetchFn: FetchFn = fetch,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs = 30_000,
  ) {}

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const url = new URL(path, this.host);
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, value);
    }
    const token = await this.getToken();
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const cause = (err as { cause?: unknown }).cause;
      const message = err instanceof Error ? err.message : String(err);
      const wrapped = new Error(`Could not reach ${this.host} (${method} ${path}): ${message}`, { cause });
      throw wrapped;
    }
    const text = await response.text();
    let json: Record<string, unknown> = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new DatabricksApiError(
            `Databricks API ${method} ${path} failed with HTTP ${response.status}: ${redact(text.slice(0, 300))}`,
            response.status,
            undefined,
            path,
          );
        }
      }
    }
    if (!response.ok) {
      const code = (json.error_code ?? json.error) as string | undefined;
      const message = (json.message ?? json.error_description ?? text.slice(0, 300)) as string;
      throw new DatabricksApiError(
        redact(`Databricks API ${method} ${path} failed (HTTP ${response.status}${code ? ` ${code}` : ''}): ${message}`),
        response.status,
        code,
        path,
      );
    }
    return json as T;
  }

  async me(): Promise<Identity> {
    const me = await this.request<{
      userName?: string;
      displayName?: string;
      id?: string;
      applicationId?: string;
      schemas?: string[];
    }>('GET', '/api/2.0/preview/scim/v2/Me');
    const userName = me.userName ?? me.applicationId ?? '';
    const isServicePrincipal =
      (me.schemas ?? []).includes(SP_SCHEMA) || !!me.applicationId || (UUID.test(userName) && !userName.includes('@'));
    return { userName, displayName: me.displayName, id: me.id, isServicePrincipal };
  }

  async generateAutoscalingCredential(endpoint: string): Promise<ExpiringToken> {
    if (!isEndpointName(endpoint)) {
      throw new Error(
        `"${endpoint}" is not an endpoint resource name. It should look like projects/<project>/branches/<branch>/endpoints/<endpoint>.`,
      );
    }
    const res = await this.request<{ token?: string; expire_time?: string }>('POST', '/api/2.0/postgres/credentials', {
      endpoint: endpoint.trim(),
    });
    return this.toCredential(res.token, res.expire_time);
  }

  async generateProvisionedCredential(instanceName: string): Promise<ExpiringToken> {
    const res = await this.request<{ token?: string; expiration_time?: string }>('POST', '/api/2.0/database/credentials', {
      instance_names: [instanceName.trim()],
      request_id: randomUUID(),
    });
    return this.toCredential(res.token, res.expiration_time);
  }

  async getEndpoint(name: string): Promise<EndpointInfo> {
    const res = await this.request<RawEndpoint>('GET', `/api/2.0/postgres/${resourcePath(name.trim())}`);
    return toEndpoint(res);
  }

  async listProjects(): Promise<ProjectInfo[]> {
    const raw = await this.listAll<{ name: string; status?: { display_name?: string }; spec?: { display_name?: string } }>(
      '/api/2.0/postgres/projects',
      'projects',
    );
    return raw.map((p) => ({ name: p.name, displayName: p.status?.display_name ?? p.spec?.display_name }));
  }

  async listBranches(project: string): Promise<BranchInfo[]> {
    const raw = await this.listAll<{ name: string; status?: { default?: boolean; current_state?: string } }>(
      `/api/2.0/postgres/${resourcePath(project)}/branches`,
      'branches',
    );
    return raw.map((b) => ({ name: b.name, isDefault: !!b.status?.default, state: b.status?.current_state }));
  }

  async listEndpoints(branch: string): Promise<EndpointInfo[]> {
    const raw = await this.listAll<RawEndpoint>(`/api/2.0/postgres/${resourcePath(branch)}/endpoints`, 'endpoints');
    return raw.map(toEndpoint);
  }

  async listInstances(): Promise<InstanceInfo[]> {
    const raw = await this.listAll<RawInstance>('/api/2.0/database/instances', 'database_instances');
    return raw.map(toInstance);
  }

  async getInstance(name: string): Promise<InstanceInfo> {
    return toInstance(await this.request<RawInstance>('GET', `/api/2.0/database/instances/${encodeURIComponent(name.trim())}`));
  }

  private async listAll<T>(path: string, key: string): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this.request<Record<string, unknown>>('GET', path, undefined, pageToken ? { page_token: pageToken } : undefined);
      items.push(...((res[key] as T[] | undefined) ?? []));
      pageToken = res.next_page_token as string | undefined;
      if (!pageToken) {
        break;
      }
    }
    return items;
  }

  private toCredential(token: string | undefined, expiry: string | undefined): ExpiringToken {
    if (!token) {
      throw new Error('Databricks returned no database credential token.');
    }
    return { token, expiresAt: parseTimestamp(expiry) ?? this.now() + 60 * 60_000 };
  }
}

interface RawEndpoint {
  name: string;
  status?: {
    current_state?: string;
    endpoint_type?: string;
    hosts?: { host?: string; read_only_host?: string };
  };
}

interface RawInstance {
  name: string;
  state?: string;
  read_write_dns?: string;
}

function toEndpoint(raw: RawEndpoint): EndpointInfo {
  return {
    name: raw.name,
    host: raw.status?.hosts?.host,
    readOnlyHost: raw.status?.hosts?.read_only_host,
    state: raw.status?.current_state,
    type: raw.status?.endpoint_type,
  };
}

function toInstance(raw: RawInstance): InstanceInfo {
  return { name: raw.name, host: raw.read_write_dns, state: raw.state };
}
