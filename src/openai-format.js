/**
 * OpenAI chat-completions <-> a single CLI prompt.
 *
 * `abacusai -p` is an agent, not a completion endpoint: it takes one prompt on
 * stdin. The messages are flattened into that prompt, and a requested JSON
 * schema is put into the prompt text (instead of the CLI's `--json-schema`,
 * whose argument format is undocumented) and the reply is checked here.
 */

const PREAMBLE =
  "You are used as a plain text-completion backend. Do not use any tools, do not read files " +
  "or run commands. Reply with the requested content only.";

function partsToText(content) {
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: "", images: 0 };
  let images = 0;
  const texts = [];
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
    else if (part?.type === "image_url" || part?.type === "input_image") images++;
  }
  return { text: texts.join("\n"), images };
}

function schemaInstruction(responseFormat) {
  if (responseFormat?.type === "json_schema" && responseFormat.json_schema?.schema) {
    return (
      "Reply with ONLY one JSON value that conforms to the following JSON Schema. " +
      "No prose, no code fences.\nJSON Schema:\n" +
      JSON.stringify(responseFormat.json_schema.schema)
    );
  }
  if (responseFormat?.type === "json_object") {
    return "Reply with ONLY one valid JSON object. No prose, no code fences.";
  }
  return null;
}

/** @returns {{ prompt: string, wantsJson: boolean, imagesOmitted: number }} */
export function buildPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = [];
  const turns = [];
  let imagesOmitted = 0;
  for (const m of messages) {
    const { text, images } = partsToText(m?.content);
    imagesOmitted += images;
    if (m?.role === "system" || m?.role === "developer") system.push(text);
    else turns.push({ role: m?.role === "assistant" ? "assistant" : "user", text });
  }
  const instruction = schemaInstruction(body?.response_format);
  const blocks = [PREAMBLE];
  if (system.length) blocks.push(`## Instructions\n${system.join("\n\n")}`);
  if (turns.length === 1) blocks.push(turns[0].text);
  else for (const t of turns) blocks.push(`${t.role === "assistant" ? "Assistant" : "User"}:\n${t.text}`);
  if (imagesOmitted) {
    blocks.push(`[${imagesOmitted} image(s) were attached but cannot be passed to this backend and were omitted.]`);
  }
  if (instruction) blocks.push(instruction);
  return { prompt: blocks.join("\n\n"), wantsJson: !!instruction, imagesOmitted };
}

/** Pull one JSON value out of a reply that may be wrapped in fences or prose. */
export function extractJson(text) {
  const trimmed = String(text ?? "").trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const first = Math.min(...["{", "["].map((c) => (trimmed.indexOf(c) === -1 ? Infinity : trimmed.indexOf(c))));
  const last = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (Number.isFinite(first) && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const c of candidates) {
    try {
      JSON.parse(c);
      return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

function num(...values) {
  for (const v of values) if (typeof v === "number" && Number.isFinite(v)) return v;
  return 0;
}

export function toChatCompletion({ id, model, text, usage }) {
  const prompt = num(usage?.inputTokens, usage?.input_tokens, usage?.prompt_tokens);
  const completion = num(usage?.outputTokens, usage?.output_tokens, usage?.completion_tokens);
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}
