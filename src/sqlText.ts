// Just enough SQL lexing for statement boundaries, the statement under the cursor and
// autocomplete: it understands comments, quoted strings, quoted identifiers and dollar
// quoting. It is not a parser.

export type TokenType = 'space' | 'word' | 'comment' | 'string' | 'ident' | 'dollar' | 'semicolon' | 'other';

export interface Token {
  type: TokenType;
  start: number;
  end: number;
  /** False for a string, quoted identifier, comment or dollar quote that runs to the end of the text. */
  closed: boolean;
}

const WORD = /[A-Za-z0-9_$\u0080-￿]/;
const SPACE = /\s/;

/** Splits SQL into tokens. Every character belongs to exactly one token. */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const n = sql.length;
  let i = 0;
  const push = (type: TokenType, start: number, end: number, closed = true) => tokens.push({ type, start, end, closed });

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    const start = i;

    if (SPACE.test(ch)) {
      while (i < n && SPACE.test(sql[i])) i++;
      push('space', start, i);
      continue;
    }

    if (ch === '-' && next === '-') {
      const newline = sql.indexOf('\n', i);
      i = newline < 0 ? n : newline;
      push('comment', start, i, newline >= 0);
      continue;
    }

    if (ch === '/' && next === '*') {
      // Block comments nest in Postgres.
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      push('comment', start, i, depth === 0);
      continue;
    }

    if (ch === "'" || ch === '"') {
      const prev = tokens[tokens.length - 1];
      // E'...' strings allow backslash escapes.
      const escapes = ch === "'" && !!prev && prev.type === 'word' && prev.end === i && /^[eE]$/.test(sql.slice(prev.start, prev.end));
      let closed = false;
      i++;
      while (i < n) {
        if (escapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      push(ch === "'" ? 'string' : 'ident', start, Math.min(i, n), closed);
      continue;
    }

    if (ch === '$') {
      const prev = tokens[tokens.length - 1];
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      // $1 parameters are not dollar quotes, and neither is a $ inside an identifier.
      if (tag && !(prev && prev.type === 'word' && prev.end === i)) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        i = close < 0 ? n : close + tag[0].length;
        push('dollar', start, i, close >= 0);
        continue;
      }
    }

    if (ch === ';') {
      i++;
      push('semicolon', start, i);
      continue;
    }

    if (WORD.test(ch)) {
      while (i < n && WORD.test(sql[i])) i++;
      push('word', start, i);
      continue;
    }

    i++;
    push('other', start, i);
  }
  return tokens;
}

export interface SqlStatement {
  /** Statement text without the trailing semicolon, including leading comments. */
  text: string;
  /** Statement text with comments removed and whitespace collapsed. */
  code: string;
  /** Offset of the first non-space character (a comment counts). */
  start: number;
  /** Offset just after the terminating semicolon, or the end of the text. */
  end: number;
}

export function splitStatements(sql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let first = -1;
  let code = '';
  const flush = (textEnd: number, end: number) => {
    const normalized = code.replace(/\s+/g, ' ').trim();
    if (normalized && first >= 0) {
      statements.push({ text: sql.slice(first, textEnd).trim(), code: normalized, start: first, end });
    }
    first = -1;
    code = '';
  };
  for (const t of tokenize(sql)) {
    if (t.type === 'semicolon') {
      flush(t.start, t.end);
      continue;
    }
    if (t.type !== 'space' && first < 0) {
      first = t.start;
    }
    code += t.type === 'comment' ? ' ' : sql.slice(t.start, t.end);
  }
  flush(sql.length, sql.length);
  return statements;
}

export function countStatements(sql: string): number {
  return splitStatements(sql).length;
}

/**
 * The statement to run for a cursor offset: the one containing it; in the gap after a
 * statement on the same line, that statement; otherwise the next one, else the previous.
 */
export function statementAt(sql: string, offset: number): SqlStatement | undefined {
  const statements = splitStatements(sql);
  const inside = statements.find((s) => offset >= s.start && offset < s.end) ?? statements.find((s) => offset === s.end);
  if (inside) {
    return inside;
  }
  const previous = [...statements].reverse().find((s) => s.end <= offset);
  const next = statements.find((s) => s.start >= offset);
  if (previous && !sql.slice(previous.end, offset).includes('\n')) {
    return previous;
  }
  return next ?? previous;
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
