const rsFormatter = new Intl.NumberFormat("en-IN", {
  maximumFractionDigits: 0,
});

export function formatRs(amount) {
  if (amount === null || amount === undefined || amount === "") {
    return "—";
  }
  const num = Number(amount);
  if (!Number.isFinite(num)) {
    return "—";
  }
  const whole = Math.round(num);
  if (whole < 0) {
    return `-Rs ${rsFormatter.format(Math.abs(whole))}`;
  }
  return `Rs ${rsFormatter.format(whole)}`;
}
