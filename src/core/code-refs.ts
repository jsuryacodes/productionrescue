/**
 * Extracting code references from prose.
 *
 * Agents describe findings in sentences that mix file paths, property accesses and whole
 * source lines. Getting this wrong is not cosmetic: dating `src/discount.js` instead of
 * `cart.currencyCode` returns the commit that *touched the file* rather than the commit that
 * *introduced the defect*, which is the difference between the right and wrong root cause.
 */

const FILE_EXTENSIONS = new Set([
  'js', 'ts', 'jsx', 'tsx', 'mjs', 'cjs', 'json', 'md', 'py', 'go', 'rb', 'java', 'yml', 'yaml',
  'lock', 'txt', 'html', 'css', 'sh', 'test', 'spec', 'toml', 'xml',
]);

export interface PropertyAccess {
  object: string;
  property: string;
  full: string;
}

/** Property accesses in `text`, excluding anything that is really a filename. */
export function propertyAccesses(text: string): PropertyAccess[] {
  const out: PropertyAccess[] = [];
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\b/g)) {
    const [full, object, property] = m;
    if (!object || !property) continue;
    if (FILE_EXTENSIONS.has(property.toLowerCase())) continue;
    out.push({ object, property, full: full! });
  }
  return out;
}

/** Text inside backticks, longest-first is rarely what you want, so preserve source order. */
export function backtickedSpans(text: string): string[] {
  return [...text.matchAll(/`([^`]{1,200})`/g)].map((m) => m[1]!).filter(Boolean);
}

/**
 * The narrowest expression worth dating with `git log -S`.
 *
 * Prefers a property access (`cart.currencyCode`) over the whole line that contains it,
 * because the line changes whenever anything on it changes while the property access only
 * changes when the defect is introduced or removed.
 */
export function narrowExpression(text: string): string | undefined {
  for (const span of backtickedSpans(text)) {
    const access = propertyAccesses(span)[0];
    if (access) return access.full;
    const identifier = span.trim();
    if (/^[A-Za-z_$][\w$]*$/.test(identifier)) return identifier;
  }
  const access = propertyAccesses(text)[0];
  if (access) return access.full;
  for (const span of backtickedSpans(text)) {
    if (span.length <= 60) return span.trim();
  }
  return undefined;
}

/** The property name being read, e.g. `currencyCode` from ``cart.currencyCode``. */
export function narrowProperty(text: string): string | undefined {
  for (const span of backtickedSpans(text)) {
    const access = propertyAccesses(span)[0];
    if (access) return access.property;
    const identifier = span.trim();
    if (/^[A-Za-z_$][\w$]*$/.test(identifier) && !FILE_EXTENSIONS.has(identifier.toLowerCase())) return identifier;
  }
  return propertyAccesses(text)[0]?.property;
}

/** Source file paths mentioned in `text`. */
export function filePaths(text: string): string[] {
  return [...text.matchAll(/\b([\w./-]+\.(?:js|ts|jsx|tsx|mjs|cjs|py|go|rb|java))\b/g)].map((m) => m[1]!);
}

/** Split call arguments on top-level commas, respecting nesting. */
export function splitArgs(args: string): string[] {
  if (!args.trim()) return [];
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of args) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  if (current.trim()) out.push(current);
  return out;
}

/** Arguments of the first `symbol(...)` call in `line`, with balanced parentheses. */
export function callArgs(line: string, symbol: string): string[] | undefined {
  const start = line.search(new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`));
  if (start === -1) return undefined;
  const open = line.indexOf('(', start);
  let depth = 0;
  for (let i = open; i < line.length; i++) {
    if (line[i] === '(') depth++;
    else if (line[i] === ')') {
      depth--;
      if (depth === 0) return splitArgs(line.slice(open + 1, i));
    }
  }
  // Unbalanced because the line was truncated; take what is there.
  return splitArgs(line.slice(open + 1));
}
