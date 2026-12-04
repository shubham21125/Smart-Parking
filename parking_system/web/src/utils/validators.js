// Client-side validation hints matching backend Pydantic / service rules.
// Server remains the final authority on every request.

export const UPI_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9]{2,}$/;
export const CARD_EXPIRY_REGEX = /^(0[1-9]|1[0-2])\/\d{2}$/;
export const CARD_CVV_REGEX = /^\d{3,4}$/;

export function validateEmailFormat(email) {
  const cleaned = String(email || "").trim().toLowerCase();
  const atIdx = cleaned.indexOf("@");
  if (atIdx < 1 || cleaned.length < 3 || cleaned.length > 255) return false;
  const domain = cleaned.slice(atIdx + 1);
  return domain.includes(".") && domain.length >= 3;
}

export function cleanValidationMsg(msg) {
  return String(msg || "Invalid value.")
    .replace(/^Value error,\s*/i, "")
    .trim();
}

export function parseFastApi422(rawBody) {
  const fieldErrors = {};
  const messages = [];
  const detail = rawBody?.detail;

  if (Array.isArray(detail)) {
    for (const item of detail) {
      if (!item || typeof item !== "object") continue;
      const locParts = Array.isArray(item.loc)
        ? item.loc.filter((part) => part !== "body" && part !== "query")
        : [];
      const field = locParts.length > 0 ? String(locParts[locParts.length - 1]) : "_form";
      const msg = cleanValidationMsg(item.msg);
      if (!fieldErrors[field]) {
        fieldErrors[field] = msg;
      }
      messages.push(field !== "_form" ? `${field}: ${msg}` : msg);
    }
  } else if (typeof detail === "string" && detail.trim()) {
    messages.push(detail.trim());
  }

  return {
    fieldErrors,
    summary: messages[0] || "Please check the highlighted fields.",
  };
}

export function validateRegisterFields({ name, email, password }) {
  const errors = {};
  const trimmedName = String(name || "").trim();
  const trimmedEmail = String(email || "").trim().toLowerCase();
  const passStr = String(password ?? "");

  if (!trimmedName) {
    errors.name = "Name is required (1–255 characters).";
  } else if (trimmedName.length > 255) {
    errors.name = "Name must be 255 characters or fewer.";
  }

  if (!validateEmailFormat(trimmedEmail)) {
    errors.email = "Enter a valid email address (e.g. driver@example.com).";
  }

  if (passStr.length < 6 || passStr.length > 128) {
    errors.password = "Password must be between 6 and 128 characters.";
  }

  return errors;
}

export function validateLoginFields({ email, password }) {
  const errors = {};
  const identifier = String(email || "").trim();
  const passStr = String(password ?? "");

  if (!identifier || identifier.length > 255) {
    errors.email = "Enter your email address or admin username.";
  }

  if (!passStr || passStr.length > 128) {
    errors.password = "Enter your password.";
  }

  return errors;
}

export function normalizeVehicleNumber(vehicleNumber) {
  return String(vehicleNumber || "").trim().toUpperCase();
}

export function validateBookingDetailsHint({ date, time, durationMin, vehicleNumber, vehicleType }) {
  const errors = {};
  const hints = {};

  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) {
    errors.date = "Choose a booking date.";
  }
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(String(time || ""))) {
    errors.time = "Choose a start time.";
  }

  const dur = Number(durationMin);
  if (!Number.isFinite(dur) || String(durationMin ?? "").trim() === "") {
    errors.duration = "Enter a booking duration in minutes.";
  } else if (dur < 30 || dur > 1440) {
    hints.duration = "Expected range is 30 to 1440 minutes; server will verify on confirm.";
  }

  const plate = normalizeVehicleNumber(vehicleNumber);
  if (!plate) {
    errors.vehicleNumber = "Enter a vehicle number (3–32 characters).";
  } else if (plate.length < 3 || plate.length > 32) {
    hints.vehicleNumber = "Must be 3–32 characters (server enforces rule).";
  }

  if (vehicleType !== "CAR" && vehicleType !== "BIKE") {
    errors.vehicleType = "Select CAR or BIKE.";
  }

  return { errors, hints };
}

export function validateUpiId(upi) {
  return UPI_REGEX.test(String(upi || "").trim());
}

export function validateUpiError(upi) {
  return validateUpiId(upi) ? null : "Invalid UPI ID: expected format like name@upi.";
}

export function formatCardNumber(value) {
  const digits = String(value || "")
    .replace(/\D/g, "")
    .slice(0, 16);
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
}

export function stripCardNumber(value) {
  return String(value || "").replace(/[\s-]/g, "");
}

export function formatCardExpiry(value) {
  const digits = String(value || "")
    .replace(/\D/g, "")
    .slice(0, 4);
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}/${digits.slice(2)}`;
}

export function formatCardCvv(value) {
  return String(value || "")
    .replace(/\D/g, "")
    .slice(0, 4);
}

export function validateCardPerField({ cardNumber, cardExpiry, cardCvv }) {
  const errors = {};
  const digits = stripCardNumber(cardNumber);
  if (!/^\d{16}$/.test(digits)) {
    errors.cardNumber = "Invalid card number: provide 16 digits for MOCK_CARD.";
  }
  if (!CARD_EXPIRY_REGEX.test(String(cardExpiry || "").trim())) {
    errors.cardExpiry = "Invalid card expiry: use MM/YY format.";
  }
  if (!CARD_CVV_REGEX.test(String(cardCvv || "").trim())) {
    errors.cardCvv = "Invalid CVV: provide 3 or 4 digits.";
  }
  return errors;
}

export function validateCardFields({ cardNumber, cardExpiry, cardCvv }) {
  const errors = validateCardPerField({ cardNumber, cardExpiry, cardCvv });
  return errors.cardNumber || errors.cardExpiry || errors.cardCvv || null;
}
