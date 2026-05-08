import * as assert from "assert";

import {
  buildStructuredOutputInstruction,
  buildStructuredOutputRetryInstruction,
  hasStructuredResponseFormat,
  ProxyToolCall,
  resolveStructuredOutput,
  StructuredResponseFormat,
  validateResponseFormatShape,
  validateStructuredOutputContent,
} from "../../src/lib/structuredOutput";

suite("Structured Output", () => {
  const responseFormat: StructuredResponseFormat = {
    type: "json_schema",
    json_schema: {
      name: "ResponseFormat",
      description: "Reply with a status and message.",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: {
            type: "string",
            enum: ["input_required", "completed", "error"],
          },
          message: {
            type: "string",
          },
        },
        required: ["status", "message"],
      },
    },
  };

  suite("validateResponseFormatShape", () => {
    test("accepts a valid json_schema response format", () => {
      assert.deepStrictEqual(validateResponseFormatShape(responseFormat), []);
      assert.strictEqual(hasStructuredResponseFormat(responseFormat), true);
    });

    test("rejects unsupported response format types", () => {
      const errors = validateResponseFormatShape({
        type: "json_object",
      });
      assert.ok(errors.some((error) => error.includes("json_schema")));
    });

    test("rejects missing schema metadata", () => {
      const errors = validateResponseFormatShape({
        type: "json_schema",
        json_schema: {
          name: "",
        },
      });
      assert.ok(errors.some((error) => error.includes("non-empty string")));
      assert.ok(errors.some((error) => error.includes("schema must be an object")));
    });
  });

  suite("instruction helpers", () => {
    test("buildStructuredOutputInstruction embeds schema and JSON-only guidance", () => {
      const instruction = buildStructuredOutputInstruction(responseFormat);
      assert.ok(instruction.includes("exactly one JSON object"));
      assert.ok(instruction.includes("ResponseFormat"));
      assert.ok(instruction.includes('"status"'));
      assert.ok(instruction.includes("Reply with a status and message."));
    });

    test("buildStructuredOutputRetryInstruction includes validation issues", () => {
      const instruction = buildStructuredOutputRetryInstruction(responseFormat, [
        "$.status: is required",
      ]);
      assert.ok(instruction.includes("did not satisfy"));
      assert.ok(instruction.includes("$.status: is required"));
    });
  });

  suite("validateStructuredOutputContent", () => {
    test("accepts valid JSON matching the schema", () => {
      const result = validateStructuredOutputContent(
        '{"status":"completed","message":"Done"}',
        responseFormat,
      );
      assert.strictEqual(result.valid, true);
      assert.strictEqual(
        result.normalizedContent,
        '{"status":"completed","message":"Done"}',
      );
    });

    test("rejects non-JSON text", () => {
      const result = validateStructuredOutputContent("hello world", responseFormat);
      assert.strictEqual(result.valid, false);
      assert.ok(result.errors[0].includes("not valid JSON"));
    });

    test("rejects JSON missing required fields", () => {
      const result = validateStructuredOutputContent(
        '{"status":"completed"}',
        responseFormat,
      );
      assert.strictEqual(result.valid, false);
      assert.ok(result.errors.some((error) => error.includes("message")));
    });

    test("rejects extra fields when additionalProperties is false", () => {
      const result = validateStructuredOutputContent(
        '{"status":"completed","message":"Done","extra":true}',
        responseFormat,
      );
      assert.strictEqual(result.valid, false);
      assert.ok(result.errors.length > 0);
    });
  });

  suite("resolveStructuredOutput", () => {
    test("returns success on first valid attempt", async () => {
      const result = await resolveStructuredOutput(
        async () => ({
          text: '{"status":"completed","message":"Done"}',
          toolCalls: [],
        }),
        responseFormat,
      );

      assert.deepStrictEqual(result, {
        kind: "success",
        content: '{"status":"completed","message":"Done"}',
        attempts: 1,
      });
    });

    test("retries once and succeeds", async () => {
      const attempts: string[] = [];
      const result = await resolveStructuredOutput(
        async (retryContext) => {
          attempts.push(retryContext ? retryContext.issues.join(" | ") : "first");
          if (!retryContext) {
            return {
              text: "Not JSON",
              toolCalls: [],
            };
          }

          return {
            text: '{"status":"completed","message":"Recovered"}',
            toolCalls: [],
          };
        },
        responseFormat,
      );

      assert.strictEqual(result.kind, "success");
      assert.strictEqual(result.attempts, 2);
      assert.deepStrictEqual(attempts.length, 2);
      assert.ok(attempts[1].includes("not valid JSON"));
    });

    test("returns error after retry failure", async () => {
      const result = await resolveStructuredOutput(
        async () => ({
          text: '{"message":"Still wrong"}',
          toolCalls: [],
        }),
        responseFormat,
      );

      assert.strictEqual(result.kind, "error");
      if (result.kind === "error") {
        assert.strictEqual(result.attempts, 2);
        assert.ok(result.details.some((detail) => detail.includes("status")));
      }
    });

    test("bypasses validation when tool calls are returned", async () => {
      const toolCalls: ProxyToolCall[] = [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "search_docs",
            arguments: '{"query":"a3tk"}',
          },
        },
      ];

      const result = await resolveStructuredOutput(
        async () => ({
          text: "",
          toolCalls,
        }),
        responseFormat,
      );

      assert.deepStrictEqual(result, {
        kind: "tool_calls",
        toolCalls,
        attempts: 1,
      });
    });
  });
});