import { apiFetch, apiFetchBlob } from "./client.js";

export function payBooking(payload, signal) {
  return apiFetch("/payments/pay", {
    method: "POST",
    body: payload,
    signal,
  });
}

export function fetchReceiptPdfBlob(receiptUrl, signal) {
  return apiFetchBlob(receiptUrl, {
    signal,
    accept: "application/pdf",
  });
}
