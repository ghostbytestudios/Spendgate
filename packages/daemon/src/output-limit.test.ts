import { describe, expect, it } from 'vitest';
import { applyOutputLimit, isGenerationRequest, outputLimitField } from './output-limit.js';

describe('output limits', () => {
  it('picks the field the provider and endpoint accept', () => {
    expect(outputLimitField('openai', '/v1/chat/completions')).toBe('max_completion_tokens');
    expect(outputLimitField('openai', '/v1/responses')).toBe('max_output_tokens');
    expect(outputLimitField('openai', '/v1/completions')).toBe('max_tokens');
    expect(outputLimitField('anthropic', '/v1/messages')).toBe('max_tokens');
    expect(outputLimitField('openrouter', '/v1/chat/completions')).toBe('max_tokens');
    expect(outputLimitField('ollama', '/api/chat')).toBe('num_predict');
    expect(outputLimitField('ollama', '/api/generate')).toBe('num_predict');
    expect(outputLimitField('ollama', '/v1/chat/completions')).toBe('max_tokens');
  });

  it('injects a missing limit and lowers one that is too high', () => {
    const chat: Record<string, unknown> = { model: 'gpt-4o', messages: [] };
    applyOutputLimit('openai', '/v1/chat/completions', chat, 400);
    expect(chat.max_completion_tokens).toBe(400);
    expect(chat.max_tokens).toBeUndefined();

    const legacy: Record<string, unknown> = { model: 'gpt-4o', max_tokens: 100_000 };
    applyOutputLimit('openai', '/v1/chat/completions', legacy, 500);
    expect(legacy.max_tokens).toBe(500);
    expect(legacy.max_completion_tokens).toBeUndefined();

    const anthropic: Record<string, unknown> = { model: 'claude-3-5-haiku-latest' };
    applyOutputLimit('anthropic', '/v1/messages', anthropic, 32);
    expect(anthropic.max_tokens).toBe(32);

    const responses: Record<string, unknown> = { model: 'gpt-4o', input: 'hi' };
    applyOutputLimit('openai', '/v1/responses', responses, 64);
    expect(responses.max_output_tokens).toBe(64);

    const ollama: Record<string, unknown> = { model: 'llama3.1', messages: [] };
    applyOutputLimit('ollama', '/api/chat', ollama, 128);
    expect(ollama.options).toEqual({ num_predict: 128 });
  });

  it('leaves a limit that is already within the budget', () => {
    const body: Record<string, unknown> = { model: 'gpt-4o-mini', max_tokens: 10 };
    applyOutputLimit('openai', '/v1/chat/completions', body, 10);
    expect(body).toEqual({ model: 'gpt-4o-mini', max_tokens: 10 });
  });

  it('treats chat and messages as generation, and embeddings as not', () => {
    expect(isGenerationRequest('/v1/chat/completions', { model: 'gpt-4o' })).toBe(true);
    expect(isGenerationRequest('/v1/messages', {})).toBe(true);
    expect(isGenerationRequest('/v1/embeddings', { input: 'hello' })).toBe(false);
    expect(isGenerationRequest('/v1/moderations', { input: 'hello' })).toBe(false);
  });
});
