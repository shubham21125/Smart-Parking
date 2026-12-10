import { apiFetch, apiFetchBlob } from "./client.js";

export function getAdminAnalytics(days = 30, signal) {
  return apiFetch("/admin/analytics", { params: { days }, signal });
}

export function getAdminMarketplaceSummary(days = 30, signal) {
  return apiFetch("/admin/marketplace-summary", { params: { days }, signal });
}

export function getAdminSlots(signal) {
  return apiFetch("/admin/slots", { signal });
}

export function setSlotMaintenance(slotId, isMaintenance, signal) {
  return apiFetch(`/admin/slots/${slotId}`, {
    method: "PATCH",
    body: { is_maintenance: Boolean(isMaintenance) },
    signal,
  });
}

export function getAdminBookings(filters = {}, signal) {
  return apiFetch("/admin/bookings", { params: filters, signal });
}

export function getAdminPayments(filters = {}, signal) {
  return apiFetch("/admin/payments", { params: filters, signal });
}

export function getAdminGateLogs(filters = {}, signal) {
  return apiFetch("/admin/gate-logs", { params: filters, signal });
}

export function fetchAdminCsvBlob(params = {}, signal) {
  return apiFetchBlob("/admin/csv-export", {
    params,
    signal,
    accept: "text/csv",
  });
}

export function getAdminListings(status = "", signal) {
  const params = status && status !== "ALL" ? { status } : undefined;
  return apiFetch("/admin/listings", { params, signal });
}

export function patchAdminListing(listingId, payload, signal) {
  return apiFetch(`/admin/listings/${listingId}`, {
    method: "PATCH",
    body: payload,
    signal,
  });
}
