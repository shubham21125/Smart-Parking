import { html } from "../utils/escape.js";
import { paginateRows } from "../utils/table.js";
import { renderEmptyState } from "./emptyState.js";
import { renderSkeleton } from "./skeleton.js";

const DEFAULT_PAGE_SIZES = [25, 50, 100];

export function renderDataTable({
  id = "admin-table",
  columns = [],
  rows = [],
  page = 1,
  pageSize = 50,
  pageSizeOptions = DEFAULT_PAGE_SIZES,
  loading = false,
  emptyTitle = "No records found",
  emptyMessage = "Adjust filters or date range to inspect records.",
} = {}) {
  if (loading) {
    return html`<div class="u-stack" data-table-loading>
      ${renderSkeleton({ variant: "card", height: 52, label: "Loading table header" })}
      ${renderSkeleton({ variant: "card", height: 220, label: "Loading table rows" })}
    </div>`;
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return renderEmptyState({ title: emptyTitle, message: emptyMessage, icon: "log" });
  }

  const pg = paginateRows(rows, page, pageSize);
  const sizeChoices = Array.from(new Set([...pageSizeOptions, pg.pageSize])).sort((a, b) => a - b);

  return html`<div data-table-id="${id}">
    <div class="sp-table-wrap" tabindex="0" role="region" aria-label="${id} records table">
      <table class="sp-table">
        <thead>
          <tr>
            ${columns.map((col) => html`<th scope="col">${col.label}</th>`)}
          </tr>
        </thead>
        <tbody>
          ${pg.slice.map(
            (row, idx) => html`<tr data-table-row-idx="${idx}">
              ${columns.map((col) => {
                const val = typeof col.render === "function" ? col.render(row) : row[col.key];
                const cellClass = col.mono ? "u-mono" : "";
                return html`<td class="${cellClass}">${val == null || val === "" ? "—" : val}</td>`;
              })}
            </tr>`
          )}
        </tbody>
      </table>
    </div>
    <div class="sp-pagination">
      <span class="u-mono" data-table-summary>
        Showing ${pg.startDisplay}–${pg.endDisplay} of ${pg.totalRows}
      </span>
      <div class="sp-pagination__controls">
        <label class="sp-pagination__size-label" for="${id}-page-size">
          <span>Rows / page</span>
          <select
            id="${id}-page-size"
            class="sp-select sp-pagination__select"
            data-table-page-size
          >
            ${sizeChoices.map(
              (sz) => html`<option value="${sz}" ${sz === pg.pageSize ? "selected" : ""}>${sz}</option>`
            )}
          </select>
        </label>
        <div class="u-cluster">
          <button
            type="button"
            class="sp-btn sp-btn--sm"
            data-table-page="${pg.page - 1}"
            ${pg.page <= 1 ? "disabled" : ""}
          >
            Prev
          </button>
          <span class="u-mono" data-table-page-info>Page ${pg.page} / ${pg.totalPages}</span>
          <button
            type="button"
            class="sp-btn sp-btn--sm"
            data-table-page="${pg.page + 1}"
            ${pg.page >= pg.totalPages ? "disabled" : ""}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  </div>`;
}

export function bindDataTableEvents(containerEl, { onPageChange, onPageSizeChange } = {}) {
  if (!containerEl) return;
  containerEl.querySelectorAll("[data-table-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetPage = Number(btn.getAttribute("data-table-page"));
      if (Number.isFinite(targetPage) && typeof onPageChange === "function") {
        onPageChange(targetPage);
      }
    });
  });

  const sizeSel = containerEl.querySelector("[data-table-page-size]");
  sizeSel?.addEventListener("change", () => {
    const nextSize = Number(sizeSel.value);
    if (Number.isFinite(nextSize) && typeof onPageSizeChange === "function") {
      onPageSizeChange(nextSize);
    }
  });
}
