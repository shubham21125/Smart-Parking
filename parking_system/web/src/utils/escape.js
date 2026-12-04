const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

const HTML_ESCAPE_RE = /[&<>"'`]/g;

export class RawHtml {
  constructor(value) {
    this.value = value == null ? "" : String(value);
  }
}

export function raw(value) {
  return value instanceof RawHtml ? value : new RawHtml(value);
}

export function escapeHtml(value) {
  if (value == null) return "";
  return String(value).replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

function serializeValue(val) {
  if (val == null || val === false) return "";
  if (val instanceof RawHtml) return val.value;
  if (Array.isArray(val)) return val.map(serializeValue).join("");
  return escapeHtml(val);
}

export function html(strings, ...values) {
  let out = "";
  for (let i = 0; i < strings.length; i += 1) {
    out += strings[i];
    if (i < values.length) {
      out += serializeValue(values[i]);
    }
  }
  return new RawHtml(out);
}
