import * as os from 'node:os';
import { overridingEnvVars } from './auth/databrickscfg';
import { isAzureHost } from './auth/types';
import { AUTH_MODE_LABELS, ConnectionConfig } from './connections';
import { openClient } from './db';
import { explainError } from './errors';
import { checkHttpsTls, checkPostgresTls, describeChain, TlsCheck } from './net';
import { LakebaseService } from './service';
import { buildSsl, TlsSettings } from './tls';

const EXTRA_ENV_VARS = [
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE',
  'REQUESTS_CA_BUNDLE',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'PGHOST',
  'PGHOSTADDR',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSSLMODE',
];

/** Names (never values) of environment variables that can affect sign-in or TLS. */
export function relevantEnvVars(env: NodeJS.ProcessEnv): string[] {
  const names = Object.keys(env).filter(
    (name) => /^(DATABRICKS_|ARM_|AZURE_)/i.test(name) || EXTRA_ENV_VARS.includes(name.toUpperCase()),
  );
  return [...new Set(names)].sort();
}

function minutesLeft(epochMs: number): string {
  const minutes = Math.round((epochMs - Date.now()) / 60_000);
  return minutes >= 0 ? `in ${minutes} min` : `${-minutes} min ago`;
}

const ENTRA_HOST = 'login.microsoftonline.com';

/** Prints one certificate check, with advice when the chain comes from a TLS-inspecting proxy. */
export function printTlsCheck(out: (line: string) => void, check: TlsCheck): void {
  if (check.ok) {
    out(`  ✓ ${check.target}: certificate trusted${check.chain.length ? ` (${describeChain(check.chain)})` : ''}`);
    return;
  }
  out(`  ✗ ${check.target}: ${check.problem}`);
  if (check.chain.length) {
    out(`    Certificate chain presented: ${describeChain(check.chain)}`);
    const top = check.chain[check.chain.length - 1].issuer;
    out(
      `    What to try: your network presents a certificate issued by "${top}", which is not trusted yet. ` +
        `Run "Lakebase: Set Up Corporate Certificate" and pick the "${top}" certificate file (.crt/.pem/.cer), ` +
        'or ask IT to install it in this computer\'s certificate store.',
    );
  }
}

/**
 * Certificate checks for a connection: its HTTPS hosts (workspace, and Microsoft sign-in for
 * Azure SPNs) when `https` is set, and the Postgres host when one is given. Returns false if any failed.
 */
export async function runCertificateChecks(
  connection: ConnectionConfig,
  deps: { out: (line: string) => void; ca: string[] | undefined; https: boolean; pgHost?: string },
): Promise<boolean> {
  const checks: Promise<TlsCheck>[] = [];
  if (deps.https && connection.host) {
    checks.push(checkHttpsTls(new URL(connection.host).hostname, Number(new URL(connection.host).port) || 443, deps.ca));
  }
  if (deps.https && connection.authMode === 'azure-spn') {
    checks.push(checkHttpsTls(ENTRA_HOST, 443, deps.ca));
  }
  if (deps.pgHost) {
    checks.push(checkPostgresTls(deps.pgHost, connection.port, deps.ca, connection.hostAddress));
  }
  const results = await Promise.all(checks);
  for (const check of results) {
    printTlsCheck(deps.out, check);
  }
  return results.every((r) => r.ok);
}

export interface DiagnosticsDeps {
  service: LakebaseService;
  out: (line: string) => void;
  env: NodeJS.ProcessEnv;
  tls: TlsSettings;
  /** Database to test against; defaults to the connection's default database. */
  database?: string;
}

/** Prints a step-by-step check of a connection. Never prints secrets or tokens. */
export async function runDiagnostics(connection: ConnectionConfig, deps: DiagnosticsDeps): Promise<boolean> {
  const { service, out, env } = deps;
  const database = deps.database ?? connection.database;
  let ok = true;
  const fail = (step: string, err: unknown) => {
    ok = false;
    const friendly = explainError(err, connection.authMode);
    out(`  ✗ ${step} failed: ${friendly.message}`);
    if (friendly.hint) {
      out(`    What to try: ${friendly.hint}`);
    }
    out(`    Details: ${friendly.detail}`);
  };

  out('');
  out(`=== Lakebase diagnostics for "${connection.name}" (${new Date().toLocaleString()}) ===`);
  out(`Sign-in mode:      ${AUTH_MODE_LABELS[connection.authMode]}`);
  if (connection.authMode === 'databricks-cli') {
    out(`Profile:           ${connection.profile ?? '(none)'}`);
  }
  out(`Databricks host:   ${connection.host || '(from profile)'}`);
  if (connection.lakebaseType === 'provisioned') {
    out(`Lakebase:          provisioned instance ${connection.instanceName ?? '(not set)'}`);
  } else {
    out(`Lakebase:          autoscaling endpoint ${connection.endpoint ?? '(not set)'}`);
  }
  if (connection.hostAddress) {
    out(`Host IP address:   ${connection.hostAddress}`);
  }
  out(`Port / database:   ${connection.port} / ${database}`);
  out(`VS Code platform:  ${os.platform()} ${os.release()}, Node ${process.versions.node}`);

  const envNames = relevantEnvVars(env);
  out(`Environment variables that can affect sign-in or TLS (names only): ${envNames.length ? envNames.join(', ') : 'none'}`);
  const overrides = overridingEnvVars(env);
  if (overrides.length && connection.authMode === 'databricks-cli') {
    out(`  ! ${overrides.join(', ')} can override the Databricks CLI profile. Unset them if the identity below is not what you expect.`);
  }
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    out('  ! NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks for HTTPS calls in this VS Code window.');
  }
  if (connection.host && ['azure-spn', 'vscode-microsoft', 'azure-cli'].includes(connection.authMode) && !isAzureHost(connection.host)) {
    out('  ! This sign-in mode uses Microsoft Entra ID, which only works with Azure Databricks workspaces (*.azuredatabricks.net).');
  }

  out('');
  out('1. Certificates');
  let ssl;
  try {
    const setup = buildSsl(deps.tls, env, os.homedir());
    ssl = setup.ssl;
    for (const note of setup.notes) {
      out(`  · ${note}`);
    }
  } catch (err) {
    fail('Certificate setup', err);
    return false;
  }
  const ca = ssl.ca as string[] | undefined;
  if (!(await runCertificateChecks(connection, { out, ca, https: true, pgHost: connection.pgHost }))) {
    ok = false;
  }

  out('');
  out('2. Sign in to Databricks');
  try {
    const signIn = await service.signIn(connection, true, true);
    out(`  ✓ Method: ${signIn.auth.summary}`);
    out(`  ✓ Workspace: ${signIn.auth.host}`);
    if (signIn.identity) {
      out(`  ✓ Signed in as: ${signIn.identity.userName}${signIn.identity.displayName ? ` (${signIn.identity.displayName})` : ''} — ${signIn.identity.isServicePrincipal ? 'service principal' : 'user'}`);
    } else {
      out('  ? Could not look up the signed-in identity (SCIM Me).');
    }
    if (signIn.warning) {
      ok = false;
      out(`  !!! ${signIn.warning}`);
    }
    out(`  ✓ Postgres user name: ${signIn.username}`);
    if (signIn.auth.tokenExpiresAt) {
      out(`  ✓ Databricks token expires ${minutesLeft(signIn.auth.tokenExpiresAt)}`);
    }
  } catch (err) {
    fail('Sign-in', err);
    return false;
  }

  out('');
  out('3. Find the Postgres host');
  try {
    const host = await service.resolvePgHost(connection);
    out(`  ✓ ${host}${connection.pgHost ? ' (set on the connection)' : ' (looked up from Databricks)'}`);
    if (connection.hostAddress) {
      out(`  ✓ Connecting to ${connection.hostAddress} (host IP address set on the connection); TLS still checks ${host}`);
    }
    if (!connection.pgHost && !(await runCertificateChecks(connection, { out, ca, https: false, pgHost: host }))) {
      ok = false;
    }
  } catch (err) {
    fail('Postgres host lookup', err);
    return false;
  }

  out('');
  out('4. Get a Lakebase database credential');
  try {
    const credential = await service.getCredential(connection, true);
    out(`  ✓ Credential issued; it expires at ${new Date(credential.expiresAt).toLocaleTimeString()} (${minutesLeft(credential.expiresAt)}).`);
    out(`  ✓ It will be refreshed automatically at ${new Date(credential.refreshAt).toLocaleTimeString()}.`);
  } catch (err) {
    fail('Credential generation', err);
    return false;
  }

  out('');
  out(`5. Connect and run SELECT current_user, version()`);
  try {
    const client = await openClient(await service.pgTarget(connection, database));
    try {
      const res = await client.query<{ current_user: string; version: string }>('SELECT current_user, version()');
      out(`  ✓ current_user: ${res.rows[0].current_user}`);
      out(`  ✓ version: ${res.rows[0].version}`);
    } finally {
      await client.end().catch(() => undefined);
    }
  } catch (err) {
    fail('Postgres connection', err);
  }

  out('');
  out(ok ? '=== All checks passed ===' : '=== Some checks failed; see above ===');
  return ok;
}
