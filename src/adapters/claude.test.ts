import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import type { SummarizerInput } from '../core/ports.js';
import { BOARD_TOOL, SYSTEM_PROMPT, buildUserMessage, parseAiResult } from '../core/prompt.js';
import { ClaudeSummarizer, createLlmClient } from './claude.js';

const input: SummarizerInput = {
  meetingTitle: '週次定例',
  summary: '',
  nextUp: '',
  items: [],
  contextSegments: [],
  newSegments: [
    { seq: 7, sourceId: 'blk-7', speaker: '田中', text: 'リリースはいつにしますか' },
    { seq: 8, sourceId: 'blk-8', speaker: '鈴木', text: '金曜でどうでしょう' },
  ],
  final: false,
};

const toolInput = {
  summary: 'リリース日を決定した',
  nextUp: 'リリース日',
  ops: [
    {
      op: 'add', id: '', ref: 'q1', kind: 'issue', text: 'リリースはいつか', detail: null, status: '', owner: null, due: null,
      parentId: null, optionMode: 'xor', axis: null, chosen: null, rationale: null, rejectedReason: null, speaker: null,
      plannedMinutes: null, from: '', to: '', linkType: '', evidence: [1, 2, 9], confidence: 'low', revisited: false, reconsider: null,
    },
  ],
};

function setup(response: unknown) {
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    messages: {
      create: async (params: Record<string, unknown>) => {
        requests.push(params);
        return response;
      },
    },
  };
  return { summarizer: new ClaudeSummarizer(client, 'claude-haiku-5-5'), requests };
}

const toolUse = (name = 'update_board', value: unknown = toolInput) => ({ type: 'tool_use', id: 'tu_1', name, input: value });

describe('ClaudeSummarizer', () => {
  it('asks the model for one forced board update with a cacheable system prompt', async () => {
    const { summarizer, requests } = setup({ stop_reason: 'tool_use', content: [toolUse()] });
    await summarizer.summarize(input);
    expect(requests).toEqual([
      {
        model: 'claude-haiku-5-5',
        max_tokens: 8000,
        system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        tools: [BOARD_TOOL],
        tool_choice: { type: 'tool', name: 'update_board' },
        messages: [{ role: 'user', content: buildUserMessage(input).text }],
      },
    ]);
  });

  it('never sends sampling parameters or a thinking configuration', async () => {
    const { summarizer, requests } = setup({ stop_reason: 'tool_use', content: [toolUse()] });
    await summarizer.summarize(input);
    for (const forbidden of ['temperature', 'top_p', 'top_k', 'thinking']) {
      expect(requests[0]).not.toHaveProperty(forbidden);
    }
  });

  it('returns the board update from the tool call, skipping thinking, text and other tool blocks', async () => {
    const { summarizer } = setup({
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', name: 'update_board', input: { summary: 'not a tool call', ops: [] }, text: 'ok' },
        toolUse('other_tool', { summary: 'wrong tool', ops: [] }),
        toolUse(),
      ],
    });
    const result = await summarizer.summarize(input);
    expect(result).toEqual(parseAiResult(toolInput, buildUserMessage(input).segmentIdByIndex));
    expect(result.summary).toBe('リリース日を決定した');
    expect(result.nextUp).toBe('リリース日');
    expect(result.ops).toHaveLength(1);
  });

  it('turns the line numbers the model cites into the ids of the transcript segments it was shown', async () => {
    const { summarizer } = setup({ stop_reason: 'tool_use', content: [toolUse()] });
    const { ops } = await summarizer.summarize(input);
    expect(ops).toEqual([
      { op: 'add', ref: 'q1', kind: 'issue', text: 'リリースはいつか', optionMode: 'xor', confidence: 'low', evidence: ['blk-7', 'blk-8'] },
    ]);
  });

  it.each(['refusal', 'max_tokens'])('fails when the model stops with %s, even if a tool block is present', async (reason) => {
    const { summarizer } = setup({ stop_reason: reason, content: [toolUse()] });
    await expect(summarizer.summarize(input)).rejects.toThrow(
      `Claude returned no usable board update (stop_reason: ${reason})`,
    );
  });

  it('fails when the response contains no board tool call', async () => {
    const { summarizer } = setup({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'sorry' }] });
    await expect(summarizer.summarize(input)).rejects.toThrow('Claude response has no update_board tool call');
  });

  it.each([[{ stop_reason: 'end_turn' }], [undefined]])('fails when the response has no content (%j)', async (response) => {
    const { summarizer } = setup(response);
    await expect(summarizer.summarize(input)).rejects.toThrow('Claude response has no update_board tool call');
  });

  it('propagates API errors', async () => {
    const boom = new Error('overloaded');
    const summarizer = new ClaudeSummarizer({ messages: { create: () => Promise.reject(boom) } }, 'm');
    await expect(summarizer.summarize(input)).rejects.toBe(boom);
  });
});

describe('createLlmClient', () => {
  it('defaults to Claude Haiku on Amazon Bedrock in the Lambda region', () => {
    const { client, model } = createLlmClient({ AWS_REGION: 'ap-northeast-1' });
    expect(client).toBeInstanceOf(AnthropicBedrockMantle);
    expect((client as AnthropicBedrockMantle).awsRegion).toBe('ap-northeast-1');
    expect(model).toBe('anthropic.claude-haiku-5-5');
  });

  it('prefers BEDROCK_REGION over the Lambda region and LLM_MODEL over the default model', () => {
    const { client, model } = createLlmClient({
      LLM_PROVIDER: 'bedrock',
      BEDROCK_REGION: 'us-west-2',
      AWS_REGION: 'ap-northeast-1',
      LLM_MODEL: 'anthropic.claude-sonnet-5-5',
    });
    expect((client as AnthropicBedrockMantle).awsRegion).toBe('us-west-2');
    expect(model).toBe('anthropic.claude-sonnet-5-5');
  });

  it('treats empty settings as unset', () => {
    const { client, model } = createLlmClient({ LLM_PROVIDER: '', LLM_MODEL: '', BEDROCK_REGION: '', AWS_REGION: 'eu-west-1' });
    expect(client).toBeInstanceOf(AnthropicBedrockMantle);
    expect((client as AnthropicBedrockMantle).awsRegion).toBe('eu-west-1');
    expect(model).toBe('anthropic.claude-haiku-5-5');
  });

  it('uses the Anthropic API with the given key when selected', () => {
    const { client, model } = createLlmClient({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(client).toBeInstanceOf(Anthropic);
    expect(client).not.toBeInstanceOf(AnthropicBedrockMantle);
    expect((client as Anthropic).apiKey).toBe('sk-ant-test');
    expect(model).toBe('claude-haiku-5-5');
  });

  it('lets LLM_MODEL override the Anthropic default; an empty value does not', () => {
    const env = { LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' };
    expect(createLlmClient({ ...env, LLM_MODEL: 'claude-opus-5-5' }).model).toBe('claude-opus-5-5');
    expect(createLlmClient({ ...env, LLM_MODEL: '' }).model).toBe('claude-haiku-5-5');
  });

  it.each([
    ['bedrock', { AWS_REGION: 'ap-northeast-1' }],
    ['anthropic', { LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' }],
  ])('gives a %s call 60 seconds and one retry', (_provider, env) => {
    const client = createLlmClient(env).client as Anthropic;
    expect(client.timeout).toBe(60_000);
    expect(client.maxRetries).toBe(1);
  });

  it('requires an API key for the Anthropic provider', () => {
    expect(() => createLlmClient({ LLM_PROVIDER: 'anthropic' })).toThrow(
      'LLM_PROVIDER=anthropic requires an Anthropic API key',
    );
  });

  it('rejects an unknown provider', () => {
    expect(() => createLlmClient({ LLM_PROVIDER: 'vertex', ANTHROPIC_API_KEY: 'k' })).toThrow(
      'Unknown LLM_PROVIDER "vertex" (expected "bedrock" or "anthropic")',
    );
  });
});
