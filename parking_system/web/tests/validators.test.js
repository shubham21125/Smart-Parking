import { describe, expect, it } from "vitest";
import {
  formatCardCvv,
  formatCardExpiry,
  formatCardNumber,
  normalizeVehicleNumber,
  parseFastApi422,
  stripCardNumber,
  validateBookingDetailsHint,
  validateCardFields,
  validateCardPerField,
  validateEmailFormat,
  validateLoginFields,
  validateRegisterFields,
  validateUpiError,
  validateUpiId,
} from "../src/utils/validators.js";

describe("auth and booking validators", () => {
  it("validates email formatting cleanly", () => {
    expect(validateEmailFormat("driver@example.com")).toBe(true);
    expect(validateEmailFormat("admin")).toBe(false);
    expect(validateEmailFormat("user@localhost")).toBe(false);
    expect(validateEmailFormat("@example.com")).toBe(false);
  });

  it("validates register inputs matching backend constraints", () => {
    expect(
      validateRegisterFields({
        name: "   ",
        email: "bad-email",
        password: "123",
      })
    ).toEqual({
      name: "Name is required (1–255 characters).",
      email: "Enter a valid email address (e.g. driver@example.com).",
      password: "Password must be between 6 and 128 characters.",
    });

    expect(
      validateRegisterFields({
        name: "a".repeat(256),
        email: "ok@example.com",
        password: "valid-password",
      }).name
    ).toBe("Name must be 255 characters or fewer.");

    expect(
      validateRegisterFields({
        name: "Priya Nair",
        email: "priya@example.com",
        password: "Password123",
      })
    ).toEqual({});
  });

  it("allows bare admin username and standard email in login validation", () => {
    expect(validateLoginFields({ email: "admin", password: "AdminPass123" })).toEqual({});
    expect(validateLoginFields({ email: "", password: "" })).toEqual({
      email: "Enter your email address or admin username.",
      password: "Enter your password.",
    });
  });

  it("parses FastAPI 422 validation error arrays into per-field messages", () => {
    const parsed = parseFastApi422({
      detail: [
        { loc: ["body", "email"], msg: "Value error, Invalid email address format.", type: "value_error" },
        { loc: ["body", "password"], msg: "String should have at least 6 characters", type: "string_too_short" },
      ],
    });
    expect(parsed.fieldErrors).toEqual({
      email: "Invalid email address format.",
      password: "String should have at least 6 characters",
    });
    expect(parsed.summary).toContain("email: Invalid email address format.");
  });

  it("normalizes vehicle plates and keeps booking range hints non-blocking", () => {
    expect(normalizeVehicleNumber("  ka01ab1234  ")).toBe("KA01AB1234");
    expect(normalizeVehicleNumber("<img src=x onerror=alert(1)>")).toBe("<IMG SRC=X ONERROR=ALERT(1)>");

    const shortDur = validateBookingDetailsHint({
      date: "2026-12-03",
      time: "10:00",
      durationMin: "15",
      vehicleNumber: "ka-01",
      vehicleType: "CAR",
    });
    expect(shortDur.errors).toEqual({});
    expect(shortDur.hints.duration).toBeTruthy();

    const blankCheck = validateBookingDetailsHint({
      date: "",
      time: "",
      durationMin: "",
      vehicleNumber: "   ",
      vehicleType: "BUS",
    });
    expect(blankCheck.errors.date).toBeTruthy();
    expect(blankCheck.errors.time).toBeTruthy();
    expect(blankCheck.errors.duration).toBeTruthy();
    expect(blankCheck.errors.vehicleNumber).toBeTruthy();
    expect(blankCheck.errors.vehicleType).toBeTruthy();
  });

  it("validates UPI IDs matching backend regex", () => {
    expect(validateUpiId("driver.01@okaxis")).toBe(true);
    expect(validateUpiId("a_b@upi")).toBe(true);
    expect(validateUpiError("driver@upi")).toBeNull();

    expect(validateUpiId("a@upi")).toBe(false);
    expect(validateUpiId("driver@u")).toBe(false);
    expect(validateUpiId("missing-at.upi")).toBe(false);
    expect(validateUpiId("bad space@upi")).toBe(false);
    expect(validateUpiError("bad")).toBe("Invalid UPI ID: expected format like name@upi.");
  });

  it("formats and strips card numbers, expiry, and CVV cleanly", () => {
    expect(formatCardNumber("4111222233334444")).toBe("4111 2222 3333 4444");
    expect(formatCardNumber("4111-ab22-3333-4444999")).toBe("4111 2233 3344 4499");
    expect(formatCardNumber("41112")).toBe("4111 2");
    expect(stripCardNumber("4111 2222 3333 4444")).toBe("4111222233334444");

    expect(formatCardExpiry("1228")).toBe("12/28");
    expect(formatCardExpiry("09")).toBe("09");
    expect(formatCardExpiry("12/289")).toBe("12/28");

    expect(formatCardCvv("12a345")).toBe("1234");
  });

  it("validates card fields with exact backend error messages", () => {
    expect(
      validateCardPerField({
        cardNumber: "4111 2222 3333 4444",
        cardExpiry: "12/28",
        cardCvv: "123",
      })
    ).toEqual({});

    expect(
      validateCardPerField({
        cardNumber: "4111 2222",
        cardExpiry: "13/28",
        cardCvv: "12",
      })
    ).toEqual({
      cardNumber: "Invalid card number: provide 16 digits for MOCK_CARD.",
      cardExpiry: "Invalid card expiry: use MM/YY format.",
      cardCvv: "Invalid CVV: provide 3 or 4 digits.",
    });

    expect(
      validateCardFields({
        cardNumber: "4111 2222 3333 4444",
        cardExpiry: "00/28",
        cardCvv: "123",
      })
    ).toBe("Invalid card expiry: use MM/YY format.");
  });
});
