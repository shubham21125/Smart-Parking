import { apiFetch } from "./client.js";

export function getMyListings(signal) {
  return apiFetch("/me/listings", { signal });
}

export function getListing(listingId, signal) {
  return apiFetch(`/listings/${listingId}`, { signal });
}

export function createListing(payload, signal) {
  return apiFetch("/listings", {
    method: "POST",
    body: payload,
    signal,
  });
}

export function updateListing(listingId, payload, signal) {
  return apiFetch(`/listings/${listingId}`, {
    method: "PUT",
    body: payload,
    signal,
  });
}

export function pauseListing(listingId, paused, signal) {
  return apiFetch(`/listings/${listingId}/pause`, {
    method: "PATCH",
    body: { paused: Boolean(paused) },
    signal,
  });
}

export function deleteListing(listingId, signal) {
  return apiFetch(`/listings/${listingId}`, {
    method: "DELETE",
    signal,
  });
}

export function previewListingAvailability(payload, signal) {
  return apiFetch("/listings/availability/preview", {
    method: "POST",
    body: payload,
    signal,
  });
}

export function updateListingAvailability(listingId, payload, signal) {
  return apiFetch(`/listings/${listingId}/availability`, {
    method: "PUT",
    body: payload,
    signal,
  });
}

export function getListingAvailability(listingId, { from, to } = {}, signal) {
  return apiFetch(`/listings/${listingId}/availability`, {
    params: { from, to },
    signal,
  });
}

export function addListingBlock(listingId, payload, signal) {
  return apiFetch(`/listings/${listingId}/blocks`, {
    method: "POST",
    body: payload,
    signal,
  });
}

export function removeListingBlock(listingId, blockId, signal) {
  return apiFetch(`/listings/${listingId}/blocks/${blockId}`, {
    method: "DELETE",
    signal,
  });
}

export function quickSellListing(listingId, payload, signal) {
  return apiFetch(`/listings/${listingId}/quick-sell`, {
    method: "POST",
    body: payload,
    signal,
  });
}

export function getMyEarnings(signal) {
  return apiFetch("/me/earnings", { signal });
}

export function getMyListingBookings({ status, limit = 50, listingId } = {}, signal) {
  return apiFetch("/me/listing-bookings", {
    params: { status, limit, listing_id: listingId },
    signal,
  });
}

export function quoteListing(listingId, payload, signal) {
  return apiFetch(`/listings/${listingId}/quote`, {
    method: "POST",
    body: payload,
    signal,
  });
}

export function searchListings(payload, signal) {
  return apiFetch("/listings/search", {
    method: "POST",
    body: payload,
    signal,
  });
}
