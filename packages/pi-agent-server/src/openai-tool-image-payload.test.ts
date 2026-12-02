import { describe, expect, it } from 'bun:test';
import type { Context } from '@earendil-works/pi-ai';
import {
  collectToolResultImageBatches,
  enhanceOpenAiToolResultImages,
} from './openai-tool-image-payload.ts';

function makeContext(): Context {
  return {
    messages: [
      { role: 'user', content: 'Inspect the slides', timestamp: 1 },
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'mcp__session__document_render',
        isError: false,
        timestamp: 2,
        content: [
          { type: 'text', text: 'Rendered 2 images of deck.pptx (10 slides in document) at 144 DPI.' },
          { type: 'text', text: 'Page 1: 1920x1080 px' },
          { type: 'image', mimeType: 'image/png', data: 'IMG_ONE' },
          { type: 'text', text: 'Page 2: 1920x1080 px' },
          { type: 'image', mimeType: 'image/png', data: 'IMG_TWO' },
        ],
      },
    ],
  };
}

describe('enhanceOpenAiToolResultImages', () => {
  it('pairs each batched document_render image 1:1 with its page caption and sets detail=high', () => {
    const context = makeContext();
    const batches = collectToolResultImageBatches(context);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.items).toEqual([
      { url: 'data:image/png;base64,IMG_ONE', caption: 'Page 1: 1920x1080 px' },
      { url: 'data:image/png;base64,IMG_TWO', caption: 'Page 2: 1920x1080 px' },
    ]);

    const rawPayload = {
      model: 'Opus',
      messages: [
        { role: 'user', content: 'Inspect the slides' },
        {
          role: 'tool',
          tool_call_id: 'call-1',
          content: 'Rendered 2 images of deck.pptx (10 slides in document) at 144 DPI.\nPage 1: 1920x1080 px\nPage 2: 1920x1080 px',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from tool result:' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG_ONE' } },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG_TWO' } },
          ],
        },
      ],
    };

    const enhanced = enhanceOpenAiToolResultImages(rawPayload, context);
    expect(enhanced.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Page 1: 1920x1080 px' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG_ONE', detail: 'high' } },
        { type: 'text', text: 'Page 2: 1920x1080 px' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG_TWO', detail: 'high' } },
      ],
    });
  });

  it('leaves unrelated user image messages untouched', () => {
    const context = makeContext();
    const rawPayload = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'User uploaded screenshot' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,OTHER' } },
          ],
        },
      ],
    };

    expect(enhanceOpenAiToolResultImages(rawPayload, context)).toBe(rawPayload);
  });
});
