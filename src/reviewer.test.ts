import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTranscript, parseAssessment } from "./reviewer.ts";

test("parseAssessment parses strict JSON", () => {
  const assessment = parseAssessment(
    '{"risk_level":"low","outcome":"allow","rationale":"routine fetch"}',
  );
  assert.deepEqual(assessment, {
    outcome: "allow",
    risk: "low",
    rationale: "routine fetch",
  });
});

test("parseAssessment tolerates prose-wrapped JSON", () => {
  const assessment = parseAssessment(
    'Here is my assessment:\n{"risk_level":"high","outcome":"deny","rationale":"reads secrets"}\nHope this helps.',
  );
  assert.deepEqual(assessment, {
    outcome: "deny",
    risk: "high",
    rationale: "reads secrets",
  });
});

test("parseAssessment defaults missing rationale", () => {
  const assessment = parseAssessment(
    '{"risk_level":"medium","outcome":"deny"}',
  );
  assert.deepEqual(assessment, {
    outcome: "deny",
    risk: "medium",
    rationale: "No rationale provided.",
  });
});

test("parseAssessment rejects invalid output", () => {
  assert.equal(parseAssessment("not json at all"), undefined);
  assert.equal(parseAssessment('{"outcome":"allow"}'), undefined);
  assert.equal(
    parseAssessment('{"risk_level":"low","outcome":"maybe"}'),
    undefined,
  );
  assert.equal(
    parseAssessment('{"risk_level":"extreme","outcome":"allow"}'),
    undefined,
  );
});

test("buildTranscript keeps the first user message as anchor", () => {
  const entries = [
    {
      type: "message",
      message: { role: "user", content: "first user prompt" },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "reply" }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "command output" }],
      },
    },
    { type: "message", message: { role: "user", content: "second prompt" } },
  ];
  const transcript = buildTranscript(entries, 10_000);
  assert.ok(transcript.includes("first user prompt"));
  assert.ok(transcript.includes("second prompt"));
  assert.ok(transcript.includes("Tool bash result: command output"));
  // Entries keep original order.
  assert.ok(
    transcript.indexOf("first user prompt") < transcript.indexOf("reply"),
  );
});

test("buildTranscript fills newest-first within budget", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "anchor prompt" } },
    {
      type: "message",
      message: { role: "user", content: `old ${"x".repeat(500)}` },
    },
    {
      type: "message",
      message: { role: "user", content: `recent ${"y".repeat(500)}` },
    },
  ];
  // Rendered sizes: anchor 19 chars, recent entry 513, old entry 510.
  // Budget fits anchor plus the recent entry, not the old one.
  const transcript = buildTranscript(entries, 545);
  assert.ok(transcript.includes("anchor prompt"));
  assert.ok(transcript.includes("recent"));
  assert.ok(!transcript.includes("old x"));
});

test("buildTranscript ignores non-message entries and empties", () => {
  assert.equal(buildTranscript([{ type: "custom" }], 1_000), "");
  assert.equal(buildTranscript([], 1_000), "");
});

test("buildTranscript truncates oversized entries", () => {
  const entries = [
    {
      type: "message",
      message: { role: "user", content: "anchor" },
    },
    {
      type: "message",
      message: { role: "user", content: "z".repeat(5_000) },
    },
  ];
  const transcript = buildTranscript(entries, 10_000);
  assert.ok(transcript.includes("…[truncated]"));
});
