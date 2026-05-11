import { validate } from "jsonschema";

export interface ResponseFormatJsonSchema {
  name: string;
  description?: string;
  strict?: boolean;
  schema: Record<string, unknown>;
}

export interface StructuredResponseFormat {
  type: "json_schema";
  json_schema: ResponseFormatJsonSchema;
}

export interface ProxyToolCall {
  id: string;
  type: string;
  function: {
    name: string;
    arguments: string;
  };
}

export interface StructuredOutputValidationResult {
  valid: boolean;
  parsed?: unknown;
  normalizedContent?: string;
  errors: string[];
}

export interface StructuredOutputRetryContext {
  attempt: number;
  previousText: string;
  issues: string[];
}

export interface StructuredOutputAttemptResult {
  text: string;
  toolCalls: ProxyToolCall[];
}

export type StructuredOutputResolution =
  | {
      kind: "success";
      content: string;
      attempts: number;
    }
  | {
      kind: "tool_calls";
      toolCalls: ProxyToolCall[];
      attempts: number;
    }
  | {
      kind: "error";
      message: string;
      details: string[];
      attempts: number;
    };

export function validateResponseFormatShape(responseFormat: unknown): string[] {
  if (responseFormat === undefined || responseFormat === null) {
    return [];
  }

  if (typeof responseFormat !== "object") {
    return ["response_format must be an object."];
  }

  const candidate = responseFormat as Partial<StructuredResponseFormat>;
  const errors: string[] = [];

  if (candidate.type !== "json_schema") {
    errors.push("response_format.type must be 'json_schema'.");
  }

  if (!candidate.json_schema || typeof candidate.json_schema !== "object") {
    errors.push("response_format.json_schema must be an object.");
    return errors;
  }

  if (typeof candidate.json_schema.name !== "string" || !candidate.json_schema.name.trim()) {
    errors.push("response_format.json_schema.name must be a non-empty string.");
  }

  if (
    !candidate.json_schema.schema ||
    typeof candidate.json_schema.schema !== "object" ||
    Array.isArray(candidate.json_schema.schema)
  ) {
    errors.push("response_format.json_schema.schema must be an object.");
  }

  return errors;
}

export function hasStructuredResponseFormat(
  responseFormat: unknown,
): responseFormat is StructuredResponseFormat {
  return validateResponseFormatShape(responseFormat).length === 0;
}

export function buildStructuredOutputInstruction(
  responseFormat: StructuredResponseFormat,
): string {
  const schemaDescription = responseFormat.json_schema.description?.trim();
  const descriptionBlock = schemaDescription
    ? `Schema description:\n${schemaDescription}\n\n`
    : "";

  return [
    "Return your next assistant response as exactly one JSON object.",
    "Do not wrap the JSON in markdown or code fences.",
    "Do not include any explanation before or after the JSON.",
    `The JSON must match the schema named '${responseFormat.json_schema.name}'.`,
    descriptionBlock.trimEnd(),
    "JSON schema:",
    JSON.stringify(responseFormat.json_schema.schema),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export function buildStructuredOutputRetryInstruction(
  responseFormat: StructuredResponseFormat,
  issues: string[],
): string {
  return [
    "Your previous response did not satisfy the required JSON schema.",
    "Return a corrected response as exactly one JSON object with no markdown or commentary.",
    `Schema name: ${responseFormat.json_schema.name}`,
    "Validation issues:",
    issues.map((issue) => `- ${issue}`).join("\n"),
    "JSON schema:",
    JSON.stringify(responseFormat.json_schema.schema),
  ].join("\n\n");
}

export function validateStructuredOutputContent(
  rawContent: string,
  responseFormat: StructuredResponseFormat,
): StructuredOutputValidationResult {
  const trimmedContent = rawContent.trim();
  if (!trimmedContent) {
    return {
      valid: false,
      errors: ["Response was empty."],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmedContent);
  } catch (error) {
    return {
      valid: false,
      errors: [
        `Response was not valid JSON: ${error instanceof Error ? error.message : "Unknown parse error"}`,
      ],
    };
  }

  const validation = validate(
    parsed,
    responseFormat.json_schema.schema as object,
  );
  if (!validation.valid) {
    return {
      valid: false,
      parsed,
      errors: validation.errors.map(formatValidationError),
    };
  }

  return {
    valid: true,
    parsed,
    normalizedContent: JSON.stringify(parsed),
    errors: [],
  };
}

export async function resolveStructuredOutput(
  executeAttempt: (
    retryContext?: StructuredOutputRetryContext,
  ) => Promise<StructuredOutputAttemptResult>,
  responseFormat: StructuredResponseFormat,
): Promise<StructuredOutputResolution> {
  const firstAttempt = await executeAttempt();
  if (firstAttempt.toolCalls.length > 0) {
    return {
      kind: "tool_calls",
      toolCalls: firstAttempt.toolCalls,
      attempts: 1,
    };
  }

  const firstValidation = validateStructuredOutputContent(
    firstAttempt.text,
    responseFormat,
  );
  if (firstValidation.valid && firstValidation.normalizedContent) {
    return {
      kind: "success",
      content: firstValidation.normalizedContent,
      attempts: 1,
    };
  }

  const retryContext: StructuredOutputRetryContext = {
    attempt: 2,
    previousText: firstAttempt.text,
    issues: firstValidation.errors,
  };

  const secondAttempt = await executeAttempt(retryContext);
  if (secondAttempt.toolCalls.length > 0) {
    return {
      kind: "tool_calls",
      toolCalls: secondAttempt.toolCalls,
      attempts: 2,
    };
  }

  const secondValidation = validateStructuredOutputContent(
    secondAttempt.text,
    responseFormat,
  );
  if (secondValidation.valid && secondValidation.normalizedContent) {
    return {
      kind: "success",
      content: secondValidation.normalizedContent,
      attempts: 2,
    };
  }

  return {
    kind: "error",
    message:
      "Model did not produce a valid JSON response matching response_format.json_schema after 2 attempts.",
    details: secondValidation.errors,
    attempts: 2,
  };
}

function formatValidationError(error: {
  property?: string;
  stack?: string;
  message?: string;
}): string {
  const property = formatJsonPath(error.property);
  if (property === "$") {
    return error.stack ?? error.message ?? "Schema validation failed.";
  }

  return `${property}: ${error.message ?? error.stack ?? "Schema validation failed."}`;
}

function formatJsonPath(property?: string): string {
  if (!property || property === "instance") {
    return "$";
  }

  if (property.startsWith("instance.")) {
    return `$.${property.slice("instance.".length)}`;
  }

  if (property.startsWith("instance[")) {
    return `$${property.slice("instance".length)}`;
  }

  return `$${property}`;
}