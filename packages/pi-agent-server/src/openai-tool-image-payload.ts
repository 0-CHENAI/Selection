import type { Context } from '@earendil-works/pi-ai';

interface ToolImageCaptionItem {
  url: string;
  caption?: string;
}

interface ToolImageBatch {
  items: ToolImageCaptionItem[];
  highDetail: boolean;
}

const TOOL_RESULT_IMAGE_INTRO = 'Attached image(s) from tool result:';

/**
 * Extract ordered image batches from toolResult messages in the exact grouping
 * that pi-ai's openai-completions adapter uses (each contiguous run of toolResult
 * messages containing images produces one synthetic user message).
 */
export function collectToolResultImageBatches(context: Context): ToolImageBatch[] {
  const batches: ToolImageBatch[] = [];
  const messages = context.messages;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'toolResult') continue;

    const items: ToolImageCaptionItem[] = [];
    let highDetail = false;
    let j = i;

    for (; j < messages.length; j += 1) {
      const toolMsg = messages[j];
      if (!toolMsg || toolMsg.role !== 'toolResult') break;

      const content = toolMsg.content;
      if (!Array.isArray(content)) continue;

      const isDocOrReadTool =
        toolMsg.toolName === 'mcp__session__document_render'
        || toolMsg.toolName === 'document_render'
        || toolMsg.toolName === 'read';

      for (let k = 0; k < content.length; k += 1) {
        const block = content[k];
        if (!block || block.type !== 'image' || typeof block.data !== 'string' || !block.mimeType) {
          continue;
        }
        const prev = k > 0 ? content[k - 1] : undefined;
        const caption =
          prev && prev.type === 'text' && typeof prev.text === 'string' && prev.text.trim().length > 0
            ? prev.text.trim()
            : undefined;
        if (isDocOrReadTool || caption !== undefined) {
          highDetail = true;
        }
        items.push({
          url: `data:${block.mimeType};base64,${block.data}`,
          caption,
        });
      }
    }

    i = j - 1;
    if (items.length > 0) {
      batches.push({ items, highDetail });
    }
  }

  return batches;
}

interface OpenAiPayloadContentPart {
  type?: string;
  text?: string;
  image_url?: {
    url?: string;
    detail?: string;
  };
}

interface OpenAiPayloadMessage {
  role?: string;
  content?: string | OpenAiPayloadContentPart[] | null;
}

interface OpenAiChatCompletionsPayload {
  messages?: OpenAiPayloadMessage[];
  [key: string]: unknown;
}

/**
 * Repair pi-ai's openai-completions payload so batched tool-result images
 * (e.g. `document_render` returning multiple slides) keep their 1:1 paired
 * page/sheet captions right next to each image block and set `detail: "high"`.
 *
 * Returns the original payload reference unchanged when no synthetic tool-image
 * user messages require rewriting.
 */
export function enhanceOpenAiToolResultImages<T>(payload: T, context: Context): T {
  if (!payload || typeof payload !== 'object') return payload;
  const typed = payload as OpenAiChatCompletionsPayload;
  if (!Array.isArray(typed.messages) || typed.messages.length === 0) return payload;

  const batches = collectToolResultImageBatches(context);
  if (batches.length === 0) return payload;

  let batchIndex = 0;
  let mutated = false;
  const nextMessages = typed.messages.map((message) => {
    if (batchIndex >= batches.length) return message;
    if (message.role !== 'user' || !Array.isArray(message.content) || message.content.length < 2) {
      return message;
    }
    const first = message.content[0];
    if (first?.type !== 'text' || first.text !== TOOL_RESULT_IMAGE_INTRO) {
      return message;
    }

    const imageParts = message.content.slice(1);
    const batch = batches[batchIndex];
    if (!batch || imageParts.length !== batch.items.length) {
      return message;
    }

    // Verify exact URL alignment before rewriting so unrelated user messages are never touched.
    for (let idx = 0; idx < imageParts.length; idx += 1) {
      const part = imageParts[idx];
      if (part?.type !== 'image_url' || part.image_url?.url !== batch.items[idx]!.url) {
        return message;
      }
    }

    batchIndex += 1;
    const hasAnyCaption = batch.items.some(item => item.caption !== undefined);
    const rebuilt: OpenAiPayloadContentPart[] = [];

    if (!hasAnyCaption) {
      rebuilt.push(first);
    }

    for (let idx = 0; idx < imageParts.length; idx += 1) {
      const item = batch.items[idx]!;
      const part = imageParts[idx]!;
      if (item.caption !== undefined) {
        rebuilt.push({ type: 'text', text: item.caption });
      }
      rebuilt.push({
        type: 'image_url',
        image_url: {
          ...part.image_url,
          url: item.url,
          ...(batch.highDetail && !part.image_url?.detail ? { detail: 'high' } : {}),
        },
      });
    }

    mutated = true;
    return {
      ...message,
      content: rebuilt,
    };
  });

  if (!mutated) return payload;
  return {
    ...typed,
    messages: nextMessages,
  } as T;
}
