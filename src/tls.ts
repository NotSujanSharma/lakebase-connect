import type * as tls from 'node:tls';
import { TrustCache, TrustSettings } from './certs';

export interface TlsSettings extends TrustSettings {
  /** Postgres only: skip certificate checks. HTTPS calls always check certificates. */
  allowInvalidCertificates: boolean;
}

export interface SslSetup {
  ssl: tls.ConnectionOptions;
  /** What was applied, for diagnostics. */
  notes: string[];
}

export const sharedTrust = new TrustCache();

/** TLS options for the Postgres connection: TLS is always on, certificates are fully checked unless the user opted out. */
export function buildSsl(settings: TlsSettings, env: NodeJS.ProcessEnv, homeDir: string, cache = sharedTrust): SslSetup {
  const trust = cache.get(settings, env, homeDir);
  const ssl: tls.ConnectionOptions = { rejectUnauthorized: !settings.allowInvalidCertificates };
  if (trust.ca) {
    ssl.ca = trust.ca;
  }
  const notes = [...trust.notes];
  notes.push(
    settings.allowInvalidCertificates
      ? 'WARNING: Postgres certificate checks are OFF (lakebaseConnect.tls.allowInvalidCertificates).'
      : 'Certificate and host name checks: on',
  );
  return { ssl, notes };
}
