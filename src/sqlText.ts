// Just enough SQL lexing to count statements and find the first keyword:
// it understands comments, quoted strings, quoted identifiers and dollar quoting.
// It is not a parser.

export interface SqlStatement {
  /** Statement text without the trailing semicolon. */
  text: string;
  /** Statement text with comments removed and whitespace collapsed. */
  code: string;
}

export function splitStatements(sql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let text = '';
  let code = '';
  let i = 0;
  const n = sql.length;

  const flush = () => {
    const normalized = code.replace(/\s+/g, ' ').trim();
    if (normalized) {
      statements.push({ text: text.trim(), code: normalized });
    }
    text = '';
    code = '';
  };

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      text += sql.slice(i, stop);
      code += ' ';
      i = stop;
      continue;
    }

    if (ch === '/' && next === '*') {
      // Block comments nest in Postgres.
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      text += sql.slice(i, j);
      code += ' ';
      i = j;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const escapes = ch === "'" && /[eE]$/.test(code) && !/[A-Za-z0-9_][eE]$/.test(code);
      let j = i + 1;
      while (j < n) {
        if (escapes && sql[j] === '\\') {
          j += 2;
          continue;
        }
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      text += sql.slice(i, j);
      code += sql.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      // $1 parameters are not dollar quotes, and neither is a $ inside an identifier.
      if (tag && !/[A-Za-z0-9_]$/.test(code)) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        const stop = close < 0 ? n : close + tag[0].length;
        text += sql.slice(i, stop);
        code += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }

    if (ch === ';') {
      flush();
      i++;
      continue;
    }

    text += ch;
    code += ch;
    i++;
  }
  flush();
  return statements;
}

export function countStatements(sql: string): number {
  return splitStatements(sql).length;
}

/** The first keyword of a statement, upper-cased, skipping comments and opening parentheses. */
export function firstKeyword(sql: string): string {
  const statement = splitStatements(sql)[0];
  if (!statement) {
    return '';
  }
  const match = /^[\s(]*([A-Za-z]+)/.exec(statement.code);
  return match ? match[1].toUpperCase() : '';
}

/** Converts a 1-based character position (as Postgres reports it) to a 1-based line and column. */
export function positionToLineColumn(sql: string, position: number): { line: number; column: number } {
  const before = sql.slice(0, Math.max(0, position - 1));
  const lines = before.split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}
