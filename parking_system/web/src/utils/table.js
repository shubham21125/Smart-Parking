export function paginateRows(rows = [], page = 1, pageSize = 50) {
  const list = Array.isArray(rows) ? rows : [];
  const parsedSize = Number(pageSize);
  const safeSize = Number.isFinite(parsedSize) && parsedSize >= 1 ? Math.floor(parsedSize) : 50;
  const totalRows = list.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / safeSize));
  const parsedPage = Number(page);
  const safePage =
    Number.isFinite(parsedPage) && parsedPage >= 1
      ? Math.min(totalPages, Math.floor(parsedPage))
      : 1;

  const startIndex = (safePage - 1) * safeSize;
  const endIndex = Math.min(totalRows, startIndex + safeSize);

  return {
    totalRows,
    totalPages,
    page: safePage,
    pageSize: safeSize,
    startIndex,
    endIndex,
    startDisplay: totalRows === 0 ? 0 : startIndex + 1,
    endDisplay: endIndex,
    slice: list.slice(startIndex, endIndex),
  };
}
