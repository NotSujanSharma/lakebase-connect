import { firstKeyword, splitStatements } from '../sqlText';

export type GuardResult = { ok: true; statement: string; mayWrite: boolean } | { ok: false; reason: string };

/** Statements that change transaction or session state and could escape the read-only wrapper. */
const BLOCKED_KEYWORDS = new Set([
  'BEGIN',
  'START',
  'COMMIT',
  'END',
  'ROLLBACK',
  'ABORT',
  'SAVEPOINT',
  'RELEASE',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'SET',
  'RESET',
  'DISCARD',
  'LISTEN',
  'UNLISTEN',
  'LOAD',
  'COPY',
]);

/**
 * Functions with side effects that a read-only transaction does not stop (or that
 * leave state on the pooled connection). Statements using them need the write path.
 * String literals are scanned too, on purpose: a DO block can EXECUTE a string.
 */
const SIDE_EFFECT_FUNCTIONS =
  /\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|set_config|pg_(try_)?advisory_\w+|dblink\w*|lo_import|lo_export|lo_unlink|lo_create|lo_from_bytea|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_file_write|pg_promote|pg_switch_wal|pg_create_restore_point|pg_logical_emit_message|pg_notify|nextval|setval)"?\s*\(/i;

/** Checks SQL sent by an AI agent before it runs. */
export function checkAiSql(sql: string): GuardResult {
  const statements = splitStatements(sql ?? '');
  if (statements.length === 0) {
    return { ok: false, reason: 'The SQL is empty.' };
  }
  if (statements.length > 1) {
    return { ok: false, reason: `Send one SQL statement per call (got ${statements.length}).` };
  }
  const keyword = firstKeyword(statements[0].text);
  if (BLOCKED_KEYWORDS.has(keyword)) {
    return {
      ok: false,
      reason: `${keyword} statements are not allowed from AI tools. Each call already runs in its own transaction; do not send transaction control or session settings.`,
    };
  }
  return { ok: true, statement: statements[0].text, mayWrite: SIDE_EFFECT_FUNCTIONS.test(statements[0].code) };
}

/** Matches a connection name against lakebaseConnect.mcp.allowedConnections. */
export function isConnectionAllowed(name: string, allowed: readonly string[]): boolean {
  const wanted = name.trim().toLowerCase();
  return allowed.some((entry) => entry.trim() === '*' || entry.trim().toLowerCase() === wanted);
}
