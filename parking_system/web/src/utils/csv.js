const ALLOWED_DATASETS = new Set(["bookings", "payments", "gate_logs", "occupancy"]);

export function buildCsvFilename(dataset = "bookings", days = 30) {
  const rawDs = String(dataset || "bookings")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
  const cleanDs = ALLOWED_DATASETS.has(rawDs) ? rawDs : rawDs || "export";
  const slug = cleanDs.replace(/_/g, "-");

  const parsedDays = Number(days);
  const safeDays =
    Number.isFinite(parsedDays) && parsedDays >= 1
      ? Math.min(365, Math.round(parsedDays))
      : 30;

  return `smartpark-${slug}-${safeDays}d.csv`;
}
