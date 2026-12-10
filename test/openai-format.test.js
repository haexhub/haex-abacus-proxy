import test from "node:test";
import assert from "node:assert/strict";
import { buildPrompt, extractJson, toChatCompletion } from "../src/openai-format.js";

test("flattens system + single user message and omits images", () => {
  const { prompt, wantsJson, imagesOmitted } = buildPrompt({
    messages: [
      { role: "system", content: "SYS" },
      { role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "data:..." } }] },
    ],
  });
  assert.equal(wantsJson, false);
  assert.equal(imagesOmitted, 1);
  assert.match(prompt, /## Instructions\nSYS/);
  assert.match(prompt, /hello/);
  assert.match(prompt, /1 image\(s\)/);
});

test("puts the json schema into the prompt", () => {
  const { prompt, wantsJson } = buildPrompt({
    messages: [{ role: "user", content: "x" }],
    response_format: { type: "json_schema", json_schema: { name: "n", schema: { type: "object" } } },
  });
  assert.equal(wantsJson, true);
  assert.match(prompt, /JSON Schema:\n\{"type":"object"\}/);
});

test("multi-turn keeps roles", () => {
  const { prompt } = buildPrompt({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] });
  assert.match(prompt, /User:\na[\s\S]*Assistant:\nb[\s\S]*User:\nc/);
});

test("extractJson unwraps fences and prose, rejects non-json", () => {
  assert.equal(extractJson('{"a":1}'), '{"a":1}');
  assert.equal(extractJson('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(extractJson('Here you go: {"a":[1,2]} Done.'), '{"a":[1,2]}');
  assert.equal(extractJson("no json"), null);
});

test("toChatCompletion reads camelCase token usage", () => {
  const c = toChatCompletion({ id: "i", model: "m", text: "t", usage: { inputTokens: 3, outputTokens: 4 } });
  assert.deepEqual(c.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  assert.equal(c.choices[0].message.content, "t");
});
