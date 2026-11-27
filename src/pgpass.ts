import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export interface PgpassEntry {
  host: string;
  port: number;
  /** Use '*' for any database. */
  database: string;
  user: string;
  password: string;
}

/** Where libpq looks: PGPASSFILE, else %APPDATA%\postgresql\pgpass.conf on Windows and ~/.pgpass elsewhere. */
export function pgpassPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, homeDir: string): string {
  if (env.PGPASSFILE) {
    return env.PGPASSFILE;
  }
  if (platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming'), 'postgresql', 'pgpass.conf');
  }
  return path.join(homeDir, '.pgpass');
}

export function escapePgpassField(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

/** Replaces this host/port/database/user's line, or appends one. Other lines are kept as they are. */
export function upsertPgpassLine(content: string, entry: PgpassEntry): string {
  const prefix = [entry.host, String(entry.port), entry.database, entry.user].map(escapePgpassField).join(':') + ':';
  const line = prefix + escapePgpassField(entry.password);
  const lines = content.split(/\r?\n/);
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  const index = lines.findIndex((l) => l.startsWith(prefix));
  if (index >= 0) {
    lines[index] = line;
  } else {
    lines.push(line);
  }
  return lines.join('\n') + '\n';
}

export async function writePgpassEntry(file: string, entry: PgpassEntry, platform: NodeJS.Platform): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let content = '';
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  await fs.writeFile(file, upsertPgpassLine(content, entry), { mode: 0o600 });
  if (platform !== 'win32') {
    // libpq ignores the file unless only the owner can read it.
    await fs.chmod(file, 0o600);
  }
}
