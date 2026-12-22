// Every text boundary an agent can read uses this before flattening, quoting, or clipping
// data. Keep newlines as record boundaries; discard other terminal controls.
export const WITHHELD_LINE = '(line withheld: looks like a secret)';

const INVISIBLE = /[\p{Cc}\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
const BEGIN_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const END_KEY = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const TOKEN = /(?:\b(?:sk|pk|rk)-[\w-]{16,}|\b[srp]k_(?:live|test)_[\w-]{10,}|\b(?:gh[pousr]_|github_pat_|sbp_|sb_secret_)[\w-]{20,}|\bnpm_[A-Za-z0-9]{20,}|\bpat-(?:na|eu)\d+-[a-f0-9-]{30,}|\bxox[abprs]-[\w-]{10,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}|\beyJ[\w-]{3,}\.[\w-]{6,}\.[\w-]{6,})/;
const AUTH = /\b(?:proxy-)?authorization\\?["']?\s*:\s*\\?["']?(?:bearer|basic)\s+[\w.~+/=-]+/i;
const AUTH_SCHEME = /\b(?:Bearer|Basic)[ \t]+(?:[\w.~+/=-]{16,}|(?=[\w.~+/-]*[0-9=])[\w.~+/=-]{8,})/i;
const BARE_BEARER = /^\s*Bearer[ \t]+(?!authentication\b|authorization\b)[\w.~+/=-]+\s*$/i;
const DB_URL = /\b[a-z][a-z\d+.-]{0,30}:\/\/[^\s:@/]+:[^\s@/]+@/i;
const SECRET_NAME = /(?:^|[_.-])(?:tokens?|secrets?|passw(?:or)?ds?|passwd|pwd|keys?|api[-_]?keys?|access[-_]?keys?|private[-_]?keys?|credentials?|authorization|auth|cookies?|code[-_]?verifier)(?:$|[_.-])/i;
const NAMED = /(?<![\w.-])(?:--?)?([\w.-]{1,120})(?:\\?["']?[ \t]*[:=][ \t]*\\?["']?)([^\s"'\\,;&}`]+)/g;
const URL_QUERY = /[?&]([\w.-]{1,120})=([^\s&;#'"]+)/g;
const OPTION = /(?<![\w.-])--?([\w.-]{1,120})[ \t]+\\?["']?([^\s"'\\,;&}`]+)/g;
const WRAPPED = /(?:^|[^\w.-])(?:--?)?([\w.-]{1,120})(?:\\?["']?[ \t]*[:=][ \t]*\\?["']?(?:Bearer|Basic)?|(?<=\S)[ \t]*)$/i;

function isReference(value) {
  return value.startsWith(WITHHELD_LINE) || /^(?:\$|<(?:redacted|withheld|placeholder)>|\[(?:redacted|withheld)\]$)/i.test(value);
}

function terminalStripper() {
  let state = 'text';
  return text => {
    const out = [];
    for (const char of text) {
      const code = char.charCodeAt(0);
      if (char === '\n') {
        out.push(char);
        if (state === 'esc' || state === 'intermediate' || state === 'csi') state = 'text';
        continue;
      }
      if (state === 'text') {
        if (char === '\x1b') state = 'esc';
        else if (char === '\x9b') state = 'csi';
        else if (char === '\x9d') state = 'osc';
        else if (char === '\x90' || char === '\x98' || char === '\x9e' || char === '\x9f') state = 'string';
        else out.push(char);
      } else if (state === 'esc') {
        if (char === '[') state = 'csi';
        else if (char === ']') state = 'osc';
        else if ('PX^_'.includes(char)) state = 'string';
        else if (code >= 0x20 && code <= 0x2f) state = 'intermediate';
        else if (code >= 0x30 && code <= 0x7e) state = 'text';
        else if (char !== '\x1b' && cleanControls(char)) { state = 'text'; out.push(char); }
      } else if (state === 'osc' || state === 'string') {
        if (char === '\x9c' || (state === 'osc' && char === '\x07')) state = 'text';
        else if (char === '\x1b') state = state === 'osc' ? 'osc-esc' : 'string-esc';
      } else if (state === 'osc-esc' || state === 'string-esc') {
        if (char === '\\' || char === '\x9c' || (state === 'osc-esc' && char === '\x07')) state = 'text';
        else if (char !== '\x1b') state = state === 'osc-esc' ? 'osc' : 'string';
      } else if (char === '\x1b') {
        state = 'esc';
      } else if (code >= (state === 'intermediate' ? 0x30 : 0x40) && code <= 0x7e) {
        state = 'text';
      } else if (code > 0x9f && !cleanControls(char)) {
        continue;
      } else if (code > 0x9f) {
        state = 'text';
        out.push(char);
      }
    }
    return out.join('');
  };
}

function sensitiveName(name) {
  // Token metadata is useful to programs and does not carry the token itself.
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  if (/^(?:(?:max|min|input|output|total|prompt|completion|reasoning|cached?|budget)[_.-]+)*tokens?(?:[_.-]+(?:count|limit|used))?$/i.test(words)
    && !/^tokens?$/i.test(words)) return false;
  if (/^(?:primary|foreign|sort|cache|partition|hash|row|column|group)[_.-]keys?$/i.test(words)) return false;
  return SECRET_NAME.test(words) && !/(?:[_.-](?:type|count|expires|expiry|endpoint|url|present|status))$/i.test(words);
}

function looksSecret(line) {
  if (TOKEN.test(line) || AUTH.test(line) || AUTH_SCHEME.test(line) || BARE_BEARER.test(line) || DB_URL.test(line)) return true;
  for (const match of line.matchAll(NAMED)) {
    if (sensitiveName(match[1]) && !isReference(match[2]) && match[2] !== '(line' && !/^[\[{]$/.test(match[2])) return true;
  }
  for (const match of line.matchAll(URL_QUERY)) {
    if (sensitiveName(match[1]) && !isReference(match[2])) return true;
  }
  for (const match of line.matchAll(OPTION)) {
    if (!match[1].startsWith('no-') && sensitiveName(match[1]) && !isReference(match[2]) && match[2] !== '(line' && !/^--[\w.-]+$/.test(match[2])) return true;
  }
  return false;
}

function wrappedSecret(line) {
  const quoted = /(?<![\w.-])([\w.-]{1,120})[ \t]*[:=][ \t]*(["'])([^"'\\]*)$/.exec(line);
  if (quoted && sensitiveName(quoted[1]) && !isReference(quoted[3])) return quoted[2];
  const match = WRAPPED.exec(line.trimEnd());
  return match && sensitiveName(match[1]) && (/[=:]/.test(match[0]) || match[0].trimStart().startsWith('-')) ? 'value' : null;
}

function cleanControls(line) {
  // A real tab is a useful separator for an explicit header. Also scan the
  // joined form so a tab placed inside a token cannot hide it.
  return line.replace(INVISIBLE, '');
}

function clip(text, maxLen, tail = false) {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (tail) {
    let from = text.length - maxLen;
    const low = text.charCodeAt(from);
    if (low >= 0xdc00 && low <= 0xdfff) from++;
    return text.slice(from);
  }
  let end = maxLen;
  const high = text.charCodeAt(end - 1);
  if (high >= 0xd800 && high <= 0xdbff) end--;
  return text.slice(0, end);
}

function lineSanitizer(inspectEscapes = true) {
  const strip = terminalStripper();
  let inKey = false;
  let wrapped = null;
  return source => {
    const terminal = strip(source + '\n').slice(0, -1);
    const result = cleanControls(terminal);
    const canonical = result.normalize('NFKC');
    const spaced = cleanControls(terminal.replace(/\t/g, ' ')).normalize('NFKC');
    const rawCanonical = cleanControls(source).normalize('NFKC');
    const begin = BEGIN_KEY.test(canonical) || BEGIN_KEY.test(rawCanonical);
    if (begin || inKey) {
      inKey = !END_KEY.test(canonical) && !END_KEY.test(rawCanonical);
      return WITHHELD_LINE;
    }
    if (wrapped) {
      if (wrapped === 'value' ? terminal.trim() : terminal.includes(wrapped)) wrapped = null;
      return WITHHELD_LINE;
    }
    wrapped = wrappedSecret(spaced) || wrappedSecret(canonical);
    if (wrapped || looksSecret(source) || looksSecret(rawCanonical) || looksSecret(spaced) || looksSecret(canonical)) return WITHHELD_LINE;
    // JSONL and tool diagnostics may show the code point as a literal escape.
    // Decode only for detection so serialized output keeps its own syntax.
    if (inspectEscapes && source.includes('\\')) {
      const decoded = source.replace(/\\(u[0-9a-f]{4}|[rtnbf])/gi, (_, encoded) =>
        encoded.length > 1 ? String.fromCharCode(parseInt(encoded.slice(1), 16))
          : ({ r: '\r', t: '\t', n: '\n', b: '\b', f: '\f' })[encoded] ?? _);
      if (decoded !== source && scanLines(decoded, false).includes(WITHHELD_LINE)) return WITHHELD_LINE;
    }
    return result;
  };
}

function scanLines(raw, inspectEscapes = true) {
  // CRLF is a line break, while a bare CR is a cursor operation which can
  // appear in the middle of a credential.
  return raw.replace(/\r\n/g, '\n').split('\n').map(lineSanitizer(inspectEscapes));
}

export function sanitizeForModel(raw, maxLen = Infinity) {
  if (!(maxLen > 0)) return '';
  const limit = Math.floor(maxLen);
  const sanitized = scanLines(raw);
  const joined = sanitized.join('\n');
  if (joined.length <= limit) return joined;
  const out = [];
  let remaining = limit;
  for (const line of sanitized) {
    if (remaining <= 0) break;
    const fitted = clip(line, remaining);
    const withheld = line === WITHHELD_LINE || looksSecret(fitted.normalize('NFKC'));
    if (withheld && remaining < WITHHELD_LINE.length) break;
    out.push(withheld ? WITHHELD_LINE : fitted);
    remaining -= fitted.length + 1;
  }
  return out.join('\n');
}

// Node's JSON source context and raw JSON preserve integer IDs outside the
// safe Number range (on Node versions that support it) when a credential elsewhere in a JSON result changes it.
const jsonWithSource = JSON;

// Older Node versions give no source text: report that integers were rounded so
// the caller can return the original text instead of the changed number.
function parseJsonResult(text, onRounded) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) {
      return jsonWithSource.rawJSON(context.source);
    }
    if (typeof value === 'number' && !context?.source && Number.isInteger(value) && !Number.isSafeInteger(value)) onRounded();
    return value;
  });
}

/** Preserve a tool result's JSON shape, including MCP image and resource payloads. */
export function sanitizeModelResult(value) {
  return sanitizeValue(value, 0);
}

function sanitizeValue(value, depth) {
  if (depth > 100) return WITHHELD_LINE;
  if (typeof value === 'string') {
    if (/^\s*[{[]/.test(value)) {
      try {
        let rounded = false;
      const json = parseJsonResult(value, () => { rounded = true; });
        const sanitized = JSON.stringify(sanitizeValue(json, depth + 1));
        const checked = sanitizeForModel(value);
        // JSON.parse can discard duplicate properties. Preserve original
        // formatting only when the inspected JSON still has the same content.
        if (sanitized === JSON.stringify(json) && (rounded || checked.includes(WITHHELD_LINE))) return checked;
        const compact = checked.replace(/"(?:[^"\\]|\\.)*"|\s+/g, part => part.startsWith('"') ? part : '');
        return compact === sanitized ? checked : sanitized;
      } catch { /* tool text is often prose, even when it starts with a bracket */ }
    }
    return sanitizeForModel(value);
  }
  if (Array.isArray(value)) return value.map(field => sanitizeValue(field, depth + 1));
  if (!value || typeof value !== 'object' || jsonWithSource.isRawJSON?.(value)) return value;
  const record = value;
  const binary = record.type === 'image' || record.type === 'audio' || record.type === 'resource'
    || typeof record.uri === 'string' && typeof record.mimeType === 'string';
  const headerName = typeof record.name === 'string' ? sanitizeForModel(record.name).normalize('NFKC') : '';
  return Object.fromEntries(Object.entries(record).map(([key, field]) => {
    const label = sanitizeForModel(key);
    if ((key === 'data' || key === 'blob') && binary && typeof field === 'string' && /^[A-Za-z0-9+/]+=*$/.test(field)) {
      return [label, field];
    }
    const literal = field !== null && field !== undefined && typeof field !== 'boolean' && field !== ''
      && (typeof field !== 'string' || !isReference(field));
    if (literal && (sensitiveName(label.normalize('NFKC')) || (key === 'value' && sensitiveName(headerName)))) return [label, WITHHELD_LINE];
    return [label, sanitizeValue(field, depth + 1)];
  }));
}
