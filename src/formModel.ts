import { isIP } from 'node:net';
import { isAzureHost } from './auth/types';
import {
  AuthMode,
  ConnectionConfig,
  DEFAULT_DATABASE,
  DEFAULT_PORT,
  LakebaseType,
  modeNeedsSecret,
  NewConnection,
  normalizeHost,
} from './connections';
import { isEndpointName } from './databricksApi';

/** What the connection form holds. Everything is text, as typed. */
export interface FormValues {
  name: string;
  authMode: AuthMode;
  host: string;
  tenantId: string;
  clientId: string;
  /** Only set when the user typed a new secret. */
  secret: string;
  profile: string;
  lakebaseType: LakebaseType;
  endpoint: string;
  instanceName: string;
  pgHost: string;
  hostAddress: string;
  port: string;
  database: string;
  allowAi: boolean;
}

export type FormField = keyof FormValues;

export interface ProfileChoice {
  name: string;
  host: string;
  kind: string;
  file: string;
}

export interface FormContext {
  validateName(name: string): string | undefined;
  /** The saved connection being edited, if any. */
  editing?: ConnectionConfig;
  hasSavedSecret: boolean;
  profiles: ProfileChoice[];
}

/** What a button needs: sign in only (Browse), sign in and connect (Test), or everything (Save). */
export type FormScope = 'signin' | 'test' | 'save';

export interface FormCheck {
  errors: Partial<Record<FormField, string>>;
  warnings: Partial<Record<FormField, string>>;
  /** Set when there are no errors. */
  connection?: NewConnection & { port: number; database: string; sslMode: 'require' };
  /** The secret to use: the new one typed, else undefined (keep the saved one). */
  secret?: string;
}

/** Which fields each sign-in mode uses. */
export const MODE_FIELDS: Record<AuthMode, FormField[]> = {
  'azure-spn': ['host', 'tenantId', 'clientId', 'secret'],
  'databricks-m2m': ['host', 'clientId', 'secret'],
  'vscode-microsoft': ['host', 'tenantId'],
  'azure-cli': ['host', 'tenantId'],
  'databricks-cli': ['profile'],
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const AZURE_MODES: AuthMode[] = ['azure-spn', 'vscode-microsoft', 'azure-cli'];

export function emptyForm(): FormValues {
  return {
    name: '',
    authMode: 'azure-spn',
    host: '',
    tenantId: '',
    clientId: '',
    secret: '',
    profile: '',
    lakebaseType: 'autoscaling',
    endpoint: '',
    instanceName: '',
    pgHost: '',
    hostAddress: '',
    port: String(DEFAULT_PORT),
    database: DEFAULT_DATABASE,
    allowAi: false,
  };
}

export function formFromConnection(c: ConnectionConfig, allowAi: boolean): FormValues {
  return {
    name: c.name,
    authMode: c.authMode,
    host: c.host,
    tenantId: c.tenantId ?? '',
    clientId: c.clientId ?? '',
    secret: '',
    profile: c.profile ?? '',
    lakebaseType: c.lakebaseType,
    endpoint: c.endpoint ?? '',
    instanceName: c.instanceName ?? '',
    pgHost: c.pgHost ?? '',
    hostAddress: c.hostAddress ?? '',
    port: String(c.port),
    database: c.database,
    allowAi,
  };
}

/** An IP address as typed, without spaces or the brackets around an IPv6 address. */
export function parseHostAddress(value: string): string {
  const trimmed = value.trim();
  return /^\[.*\]$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

/** True when the form must have a newly typed secret (none saved for this mode). */
export function needsNewSecret(values: FormValues, ctx: FormContext): boolean {
  if (!modeNeedsSecret(values.authMode) || values.secret.trim()) {
    return false;
  }
  return !(ctx.editing && ctx.editing.authMode === values.authMode && ctx.hasSavedSecret);
}

/** Validates the form for a button and builds the connection to save or try. */
export function checkForm(values: FormValues, ctx: FormContext, scope: FormScope = 'save'): FormCheck {
  const errors: FormCheck['errors'] = {};
  const warnings: FormCheck['warnings'] = {};
  const v = values;
  const used = new Set(MODE_FIELDS[v.authMode] ?? []);
  if (!MODE_FIELDS[v.authMode]) {
    errors.authMode = 'Choose a sign-in mode.';
  }

  if (scope === 'save') {
    const nameError = ctx.validateName(v.name);
    if (nameError) {
      errors.name = nameError;
    }
  }

  let host = '';
  if (used.has('host')) {
    if (!v.host.trim()) {
      errors.host = 'Enter the workspace URL.';
    } else {
      try {
        host = normalizeHost(v.host);
        if (AZURE_MODES.includes(v.authMode) && !isAzureHost(host)) {
          warnings.host = 'This sign-in mode uses Microsoft Entra ID, which only works with Azure Databricks (*.azuredatabricks.net).';
        }
      } catch {
        errors.host = 'That is not a valid URL.';
      }
    }
  }
  if (used.has('tenantId')) {
    const tenant = v.tenantId.trim();
    if (!tenant && v.authMode === 'azure-spn') {
      errors.tenantId = 'Enter the tenant ID.';
    } else if (tenant && !GUID.test(tenant) && !DOMAIN.test(tenant)) {
      errors.tenantId = 'Use the tenant GUID or a domain such as contoso.onmicrosoft.com.';
    }
  }
  if (used.has('clientId') && !GUID.test(v.clientId.trim())) {
    errors.clientId = 'The client ID is a GUID like 00000000-0000-0000-0000-000000000000.';
  }
  if (used.has('secret') && needsNewSecret(v, ctx)) {
    errors.secret = ctx.editing && ctx.editing.authMode !== v.authMode ? 'Enter the secret for this sign-in mode.' : 'Enter the secret.';
  }
  let profileHost = '';
  if (used.has('profile')) {
    const profile = ctx.profiles.find((p) => p.name === v.profile);
    if (!v.profile) {
      errors.profile = ctx.profiles.length ? 'Choose a profile.' : 'No profiles found. Run "databricks auth login --host <workspace-url>" first.';
    } else if (!profile) {
      errors.profile = `Profile "${v.profile}" is not in your Databricks config file any more.`;
    } else if (!profile.host) {
      errors.profile = `Profile "${v.profile}" has no host.`;
    } else {
      try {
        profileHost = normalizeHost(profile.host);
      } catch {
        errors.profile = `Profile "${v.profile}" has an invalid host.`;
      }
    }
  }

  const hostAddress = parseHostAddress(v.hostAddress ?? '');
  if (scope !== 'signin') {
    if (v.lakebaseType === 'provisioned') {
      if (!v.instanceName.trim()) {
        errors.instanceName = 'Enter the database instance name, or use Browse.';
      }
    } else if (!isEndpointName(v.endpoint)) {
      errors.endpoint = v.endpoint.trim()
        ? 'Use the form projects/<project-id>/branches/<branch-id>/endpoints/<endpoint-id>.'
        : 'Enter the endpoint, or use Browse.';
    }
    const port = Number(v.port.trim());
    if (!/^\d+$/.test(v.port.trim()) || port < 1 || port > 65535) {
      errors.port = 'Enter a port number (usually 5432).';
    }
    if (!v.database.trim()) {
      errors.database = 'Enter a database name (usually databricks_postgres).';
    }
    if (v.pgHost.trim() && /[\s/:]/.test(v.pgHost.trim())) {
      errors.pgHost = 'Enter only the host name, without a scheme, port or path.';
    }
    if (hostAddress && !isIP(hostAddress)) {
      errors.hostAddress = 'Enter an IP address, such as 10.0.0.4. To use a different host name, set the Postgres host instead.';
    }
  }

  if (Object.keys(errors).length) {
    return { errors, warnings };
  }
  const connection: FormCheck['connection'] = {
    name: v.name.trim(),
    authMode: v.authMode,
    host: used.has('profile') ? profileHost : host,
    tenantId: used.has('tenantId') && v.tenantId.trim() ? v.tenantId.trim() : undefined,
    clientId: used.has('clientId') ? v.clientId.trim() : undefined,
    profile: used.has('profile') ? v.profile : undefined,
    lakebaseType: v.lakebaseType,
    endpoint: v.lakebaseType === 'autoscaling' ? v.endpoint.trim() || undefined : undefined,
    instanceName: v.lakebaseType === 'provisioned' ? v.instanceName.trim() || undefined : undefined,
    pgHost: v.pgHost.trim() || undefined,
    hostAddress: hostAddress || undefined,
    port: Number(v.port.trim()) || DEFAULT_PORT,
    database: v.database.trim() || DEFAULT_DATABASE,
    sslMode: 'require',
  };
  return { errors, warnings, connection, secret: used.has('secret') && v.secret.trim() ? v.secret.trim() : undefined };
}
