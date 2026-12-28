// Evidence is data, including diagnostics, command lines and assertion values.
// Keep it in one cell and out of Markdown links, formatting and raw HTML.
export function code(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "undefined"
  const escaped = text.replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    c => JSON.stringify(c).slice(1, -1) === c ? "\\u" + c.charCodeAt(0).toString(16) : JSON.stringify(c).slice(1, -1))
    .replace(/[&<>|`*_[\]\\~]/g, c => `&#${c.charCodeAt(0)};`)
  return `<code>${escaped}</code>`
}

// Titles are fixed labels, not archived text.
export function details(title, body) {
  return `<details><summary>${title}</summary>\n\n${body}\n\n</details>`
}
