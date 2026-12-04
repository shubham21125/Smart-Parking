import { apiFetch, apiFetchBlob } from "./client.js";

export function createBooking(payload, signal) {
  return apiFetch("/bookings", {
    method: "POST",
    body: payload,
    signal,
  });
}

export function getBookings(signal) {
  return apiFetch("/bookings", { signal });
}

export function cancelBooking(bookingId, signal) {
  return apiFetch(`/bookings/${bookingId}`, {
    method: "DELETE",
    signal,
  });
}

export function fetchBookingQrBlob(bookingId, signal) {
  return apiFetchBlob(`/bookings/${bookingId}/qr.png`, {
    signal,
    accept: "image/png",
  });
}
