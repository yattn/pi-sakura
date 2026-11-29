import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { Api, Model, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";
import { MODEL_SPECS } from "./catalog.ts";

const OMITTED = "[Image omitted from this request due to Sakura's image limit. Read it again if needed.]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Work on serialized Chat Completions messages: Pi also converts tool-result
// images into user message content here. Count every image_url block, including
// repeated images, in wire order. Never mutate the input or session history.
export function limitRequestImages(payload: unknown, maxImages: number): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
  const messages = payload.messages.slice();
  let remaining = maxImages;
  let changed = false;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message: unknown = messages[i];
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    const content = message.content.slice();
    let messageChanged = false;
    for (let j = content.length - 1; j >= 0; j--) {
      const block: unknown = content[j];
      if (!isRecord(block) || block.type !== "image_url") continue;
      if (remaining > 0) {
        remaining--;
      } else {
        content[j] = { type: "text", text: OMITTED };
        messageChanged = true;
      }
    }
    if (messageChanged) {
      messages[i] = { ...message, content };
      changed = true;
    }
  }
  return changed ? { ...payload, messages } : payload;
}

function imageLimit(model: Model<Api>): number {
  if (!model.input.includes("image")) return 0;
  return MODEL_SPECS.find((spec) => spec.id === model.id)?.maxImages ?? 3;
}

// Preserve the caller's hook (including async payload replacements) and apply
// the limit afterwards. Both stream entry points must enforce the same rule.
function withImageLimit<T extends StreamOptions>(options: T): T {
  return {
    ...options,
    async onPayload(payload: unknown, model: Model<Api>) {
      const replacement = await options.onPayload?.(payload, model);
      const effective = replacement === undefined ? payload : replacement;
      const limited = limitRequestImages(effective, imageLimit(model));
      return limited === effective ? replacement : limited;
    },
  };
}

export function sakuraCompletionsApi(api: ProviderStreams = openAICompletionsApi()): ProviderStreams {
  return {
    ...api,
    stream(model, context, options) {
      return api.stream(model, context, withImageLimit(options ?? {}));
    },
    streamSimple(model, context, options) {
      return api.streamSimple(model, context, withImageLimit(options ?? {}));
    },
  };
}
