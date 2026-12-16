import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { card } from '../core/fixture.test.helper.js';
import type { SummarizerInput } from '../core/ports.js';
import { BOARD_TOOL, SYSTEM_PROMPT, buildUserMessage, parseAiResult } from '../core/prompt.js';
import { ClaudeSummarizer, createClaudeSummarizer, createLlmClient } from './claude.js';
import type { ClaudeOptions } from './claude.js';

const input: SummarizerInput = {
  meetingTitle: '週次定例',
  summary: '',
  nextUp: '',
  items: [card({ id: 'i1', kind: 'issue', text: '価格を決める' })],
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

function setup(response: unknown, options?: ClaudeOptions) {
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    messages: {
      create: async (params: Record<string, unknown>) => {
        requests.push(params);
        return response;
      },
    },
  };
  return { summarizer: new ClaudeSummarizer(client, 'claude-haiku-5-5', options), requests };
}

/** The text of the (one) user message of a request, whether it is sent as a string or as content blocks. */
function userText(request: Record<string, unknown> | undefined): string {
  const [message] = request?.messages as Array<{ role: string; content: string | Array<{ type: string; text: string }> }>;
  expect(message?.role).toBe('user');
  const content = message?.content;
  return typeof content === 'string' ? content : (content ?? []).map((block) => block.text).join('');
}

const toolUse = (name = 'update_board', value: unknown = toolInput) => ({ type: 'tool_use', id: 'tu_1', name, input: value });

describe('ClaudeSummarizer', () => {
  it('asks the model for one forced board update with a cacheable system prompt', async () => {
    const { summarizer, requests } = setup({ stop_reason: 'tool_use', content: [toolUse()] });
    await summarizer.summarize(input);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      model: 'claude-haiku-5-5',
      tools: [BOARD_TOOL],
      tool_choice: { type: 'tool', name: 'update_board' },
    });
    // The system prompt is the cacheable prefix of every request.
    const system = requests[0]?.system as Array<{ type: string; text: string; cache_control?: unknown }>;
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } });
    expect(requests[0]?.max_tokens).toBeGreaterThan(0);
    // The model is shown the transcript it has to digest and the board as it is.
    const shown = userText(requests[0]);
    for (const needed of ['リリースはいつにしますか', '金曜でどうでしょう', '田中', '価格を決める', '週次定例']) expect(shown).toContain(needed);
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
    await expect(summarizer.summarize(input)).rejects.toThrow(new RegExp(reason));
  });

  it('fails when the response contains no board tool call', async () => {
    const { summarizer } = setup({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'sorry' }] });
    await expect(summarizer.summarize(input)).rejects.toThrow(/update_board tool call/);
  });

  it.each([[{ stop_reason: 'end_turn' }], [undefined]])('fails when the response has no content (%j)', async (response) => {
    const { summarizer } = setup(response);
    await expect(summarizer.summarize(input)).rejects.toThrow(/update_board tool call/);
  });

  it('propagates API errors', async () => {
    const boom = new Error('overloaded');
    const summarizer = new ClaudeSummarizer({ messages: { create: () => Promise.reject(boom) } }, 'm');
    await expect(summarizer.summarize(input)).rejects.toBe(boom);
  });
});

describe('ClaudeSummarizer: tool choice', () => {
  const ok = { stop_reason: 'tool_use', content: [toolUse()] };
  const FORCED = { type: 'tool', name: 'update_board' };
  const AUTO = { type: 'auto' };
  const plain = buildUserMessage(input).text;
  const finalInput: SummarizerInput = { ...input, final: true };

  it('forces the tool call when told to, exactly like the default', async () => {
    const forced = setup(ok, { toolChoice: 'forced' });
    const byDefault = setup(ok, {});
    await forced.summarizer.summarize(input);
    await byDefault.summarizer.summarize(input);
    expect(forced.requests[0]?.tool_choice).toEqual(FORCED);
    expect(forced.requests).toEqual(byDefault.requests);
    expect(userText(forced.requests[0])).toBe(plain);
  });

  it('with auto lets the model choose and asks it in the message to call the board tool', async () => {
    const { summarizer, requests } = setup(ok, { toolChoice: 'auto' });
    const result = await summarizer.summarize(input);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: 'claude-haiku-5-5', tool_choice: AUTO, tools: [BOARD_TOOL], max_tokens: 8000 });
    const sent = userText(requests[0]);
    expect(sent.startsWith(plain)).toBe(true);
    expect(sent.slice(plain.length)).toContain('update_board');
    // The system prompt (the cached prefix) is the same in both modes.
    expect(requests[0]?.system).toMatchObject([{ text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    expect(result.summary).toBe('リリース日を決定した');
  });

  it('does not add the instruction to a forced call', async () => {
    const { summarizer, requests } = setup(ok, { toolChoice: 'forced' });
    await summarizer.summarize(input);
    expect(userText(requests[0])).toBe(plain);
  });

  it('with auto treats an answer without the board tool call as a failure', async () => {
    const { summarizer } = setup({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ここまでの要約です' }] }, { toolChoice: 'auto' });
    await expect(summarizer.summarize(input)).rejects.toThrow(/update_board tool call/);
  });

  it('uses the final model for final passes only, asking it with auto', async () => {
    const { summarizer, requests } = setup(ok, { finalModel: 'claude-opus-5-5' });
    await summarizer.summarize(input);
    await summarizer.summarize(finalInput);
    expect(requests.map((r) => [r.model, r.tool_choice])).toEqual([
      ['claude-haiku-5-5', FORCED],
      ['claude-opus-5-5', AUTO],
    ]);
    expect(userText(requests[0])).toBe(plain);
    const finalText = buildUserMessage(finalInput).text;
    expect(userText(requests[1]).startsWith(finalText)).toBe(true);
    expect(userText(requests[1]).length).toBeGreaterThan(finalText.length);
  });

  it('keeps the configured tool choice for a final model of the haiku family', async () => {
    const forced = setup(ok, { finalModel: 'anthropic.claude-haiku-5-5' });
    await forced.summarizer.summarize(finalInput);
    expect(forced.requests[0]).toMatchObject({ model: 'anthropic.claude-haiku-5-5', tool_choice: FORCED });
    expect(userText(forced.requests[0])).toBe(buildUserMessage(finalInput).text);

    const auto = setup(ok, { finalModel: 'anthropic.claude-haiku-5-5', toolChoice: 'auto' });
    await auto.summarizer.summarize(finalInput);
    expect(auto.requests[0]).toMatchObject({ model: 'anthropic.claude-haiku-5-5', tool_choice: AUTO });
  });

  it('keeps auto for every pass when it is configured, with or without a final model', async () => {
    const { summarizer, requests } = setup(ok, { toolChoice: 'auto', finalModel: 'claude-sonnet-5-5' });
    await summarizer.summarize(input);
    await summarizer.summarize(finalInput);
    expect(requests.map((r) => [r.model, r.tool_choice])).toEqual([
      ['claude-haiku-5-5', AUTO],
      ['claude-sonnet-5-5', AUTO],
    ]);
  });

  it('uses the regular model and tool choice for final passes when no final model is set', async () => {
    for (const options of [{}, { finalModel: '' }, { finalModel: undefined }]) {
      const { summarizer, requests } = setup(ok, options);
      await summarizer.summarize(finalInput);
      expect(requests[0]).toMatchObject({ model: 'claude-haiku-5-5', tool_choice: FORCED });
    }
  });
});

describe('createLlmClient: how the model is asked', () => {
  const env = { LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' };

  it.each([
    ['bedrock', { AWS_REGION: 'ap-northeast-1' }],
    ['anthropic', env],
  ])('defaults to a forced tool call and no final model (%s)', (_provider, base) => {
    expect(createLlmClient(base).options).toEqual({ toolChoice: 'forced', finalModel: '' });
    expect(createLlmClient({ ...base, LLM_TOOL_CHOICE: '', LLM_FINAL_MODEL: '' }).options).toEqual({ toolChoice: 'forced', finalModel: '' });
  });

  it.each([
    ['bedrock', { AWS_REGION: 'ap-northeast-1' }],
    ['anthropic', env],
  ])('reads LLM_TOOL_CHOICE and LLM_FINAL_MODEL (%s)', (_provider, base) => {
    expect(createLlmClient({ ...base, LLM_TOOL_CHOICE: 'auto', LLM_FINAL_MODEL: 'claude-opus-5-5' }).options).toEqual({
      toolChoice: 'auto',
      finalModel: 'claude-opus-5-5',
    });
    expect(createLlmClient({ ...base, LLM_TOOL_CHOICE: 'forced' }).options.toolChoice).toBe('forced');
  });

  it('rejects an unknown LLM_TOOL_CHOICE', () => {
    expect(() => createLlmClient({ ...env, LLM_TOOL_CHOICE: 'any' })).toThrow(/LLM_TOOL_CHOICE/);
  });
});

describe('createClaudeSummarizer', () => {
  /** Captures what the summarizer sends to the client it was built with. */
  async function requestOf(env: Record<string, string>, final: boolean): Promise<Record<string, unknown>> {
    const sent: Array<Record<string, unknown>> = [];
    const fake = {
      messages: {
        create: async (params: Record<string, unknown>) => {
          sent.push(params);
          return { stop_reason: 'tool_use', content: [toolUse()] };
        },
      },
    };
    // The environment is read by the real createLlmClient; only the client it built is replaced.
    const summarizer = createClaudeSummarizer({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-test', ...env }, (e) => ({ ...createLlmClient(e), client: fake }));
    await summarizer.summarize({ ...input, final });
    return sent[0] as Record<string, unknown>;
  }

  it('builds the summarizer the environment describes', async () => {
    expect(await requestOf({}, true)).toMatchObject({ model: 'claude-haiku-5-5', tool_choice: { type: 'tool', name: 'update_board' } });
    expect(await requestOf({ LLM_MODEL: 'claude-sonnet-5-5', LLM_TOOL_CHOICE: 'auto' }, false)).toMatchObject({
      model: 'claude-sonnet-5-5',
      tool_choice: { type: 'auto' },
    });
    const withFinal = { LLM_FINAL_MODEL: 'claude-opus-5-5' };
    expect(await requestOf(withFinal, false)).toMatchObject({ model: 'claude-haiku-5-5', tool_choice: { type: 'tool', name: 'update_board' } });
    expect(await requestOf(withFinal, true)).toMatchObject({ model: 'claude-opus-5-5', tool_choice: { type: 'auto' } });
  });

  it('fails like createLlmClient for an unusable environment', () => {
    expect(() => createClaudeSummarizer({ LLM_PROVIDER: 'anthropic' })).toThrow(/API key/);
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
    expect(() => createLlmClient({ LLM_PROVIDER: 'anthropic' })).toThrow(/API key/);
  });

  it('rejects an unknown provider', () => {
    expect(() => createLlmClient({ LLM_PROVIDER: 'vertex', ANTHROPIC_API_KEY: 'k' })).toThrow(/LLM_PROVIDER/);
  });
});
