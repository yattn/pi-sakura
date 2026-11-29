import assert from "node:assert/strict";
import test from "node:test";
import { limitRequestImages, sakuraCompletionsApi } from "../extensions/image-limit.ts";
import { MODEL_SPECS } from "../extensions/catalog.ts";

const image = (id) => ({ type: "image_url", image_url: { url: "data:image/png;base64," + id } });
const text = (value) => ({ type: "text", text: value });
const message = (...content) => ({ role: "user", content });
const images = (payload) => payload.messages.flatMap((m) =>
  Array.isArray(m.content) ? m.content.filter((b) => b.type === "image_url").map((b) => b.image_url.url) : []);
const payload = (...messages) => ({ model: "example", messages, tools: [{ type: "function", function: { name: "read" } }] });

test("at or below the limit, the original payload is returned", () => {
  for (let n = 0; n <= 3; n++) {
    const p = payload(message(text("prompt"), ...Array.from({ length: n }, (_, i) => image(i))));
    assert.equal(limitRequestImages(p, 3), p);
  }
  for (const p of [null, undefined, {}, { messages: "invalid" }]) {
    assert.equal(limitRequestImages(p, 3), p);
  }
});

test("keeps latest three images across messages, including read results, without mutation", () => {
  const call = { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] };
  const tool = { role: "tool", tool_call_id: "call_1", content: "read result" };
  const p = payload(message(image(1), text("first"), image(2)), call, tool,
    message(text("attached images"), image(3), image(4)), message(image(5)), { role: "user", content: "text-only follow-up" });
  const original = structuredClone(p);
  const result = limitRequestImages(p, 3);
  assert.deepEqual(images(result), [3, 4, 5].map((n) => image(n).image_url.url));
  assert.deepEqual(p, original);
  assert.equal(result.messages[0].content[0].type, "text");
  assert.match(result.messages[0].content[0].text, /Image omitted/);
  assert.deepEqual(result.messages[0].content[1], text("first"));
  assert.match(result.messages[0].content[2].text, /Image omitted/);
  assert.equal(result.messages[1], call);
  assert.equal(result.messages[2], tool);
  assert.equal(result.messages[3], p.messages[3]);
  assert.equal(result.messages[5], p.messages[5]);
  assert.equal(result.tools, p.tools);
  assert.equal(limitRequestImages(result, 3), result);
});

test("counts repeats and handles more than three images in the same message", () => {
  const p = payload(message(image(1), image(2), image(2), image(2), image(2)));
  const result = limitRequestImages(p, 3);
  assert.deepEqual(images(result), Array(3).fill(image(2).image_url.url));
  assert.equal(result.messages[0].content[0].type, "text");
  assert.equal(result.messages[0].content[1].type, "text");
  assert.equal(images(limitRequestImages(p, 0)).length, 0);
});

test("both provider stream paths enforce model limits after the caller payload hook", async () => {
  const p = payload(message(image(1), image(2), image(3), image(4)));
  const original = structuredClone(p);
  const calls = [];
  const invoke = async (model, context, options) => {
    calls.push({ context, options });
    const replacement = await options.onPayload(p, model);
    return replacement === undefined ? p : replacement;
  };
  const api = sakuraCompletionsApi({ stream: invoke, streamSimple: invoke });
  const context = { messages: [] };
  const signal = new AbortController().signal;
  for (const method of ["stream", "streamSimple"]) {
    for (const spec of MODEL_SPECS) {
      const model = { id: spec.id, input: spec.input, provider: "sakura" };
      const result = await api[method](model, context, {
        signal,
        onPayload: async (body, receivedModel) => {
          assert.equal(body, p);
          assert.equal(receivedModel, model);
          return { ...body, messages: [...body.messages, message(image(5))] };
        },
      });
      assert.deepEqual(images(result), spec.maxImages ? [3, 4, 5].map((n) => image(n).image_url.url) : []);
      assert.equal(calls.at(-1).context, context);
      assert.equal(calls.at(-1).options.signal, signal);
    }
    const model = { id: "future-model", input: ["text", "image"] };
    assert.equal(images(await api[method](model, context)).length, 3);
    assert.equal(images(await api[method](model, context, { onPayload: () => undefined })).length, 3);
    const small = payload(message(image(1)));
    assert.equal(await api[method](model, context, { onPayload: () => small }), small);
    assert.equal(await api[method](model, context, { onPayload: () => null }), null);
    await assert.rejects(api[method](model, context, { onPayload: () => { throw new Error("hook failed"); } }), /hook failed/);
  }
  assert.deepEqual(p, original);
});
