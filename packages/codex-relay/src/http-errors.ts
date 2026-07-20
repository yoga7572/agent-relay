import type { z } from "zod";

import type { ErrorResponse } from "./api-schema.js";

export function validationError(error: z.ZodError): ErrorResponse {
  return apiError(
    "invalid_request",
    "Request body did not match the Codex Relay API schema.",
    error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`),
  );
}

export function apiError(code: string, message: string, issues?: string[]): ErrorResponse {
  return {
    error: {
      code,
      message,
      issues,
    },
  };
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Codex run failed.";
}
