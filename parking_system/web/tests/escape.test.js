import { describe, expect, it } from "vitest";
import { escapeHtml, html, raw } from "../src/utils/escape.js";

describe("HTML escaping and safe template", () => {
  it("escapes XSS vehicle plates and special characters", () => {
    const payload = '<img src=x onerror=alert(1)>';
    const escaped = escapeHtml(payload);
    expect(escaped).toBe("&lt;img src=x onerror=alert(1)&gt;");
    expect(escaped).not.toContain("<");
    expect(escaped).not.toContain(">");
  });

  it("escapes interpolated values by default in html tagged templates", () => {
    const xssPlate = '<img src=x onerror=alert(1)>';
    const out = html`<td class="u-mono">${xssPlate}</td>`.value;
    expect(out).toBe('<td class="u-mono">&lt;img src=x onerror=alert(1)&gt;</td>');
  });

  it("allows nested html templates and explicit raw() fragments", () => {
    const chip = html`<span>${"SAFE & <TAG>"}</span>`;
    const row = html`<div>${chip}${raw("<b>trusted</b>")}</div>`.value;
    expect(row).toBe("<div><span>SAFE &amp; &lt;TAG&gt;</span><b>trusted</b></div>");
  });
});
