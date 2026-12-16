import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';
import type { Summarizer, SummarizerInput } from '../core/ports.js';
import { BOARD_TOOL, SYSTEM_PROMPT, buildUserMessage, parseAiResult } from '../core/prompt.js';
import type { AiResult } from '../core/types.js';

/** The part of the Anthropic clients (`@anthropic-ai/sdk`, `@anthropic-ai/bedrock-sdk`) this adapter uses. */
export interface LlmClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  messages: { create(params: any): Promise<any> };
}

const MAX_TOKENS = 8000;

/**
 * How the model is made to answer with the board tool:
 *  - 'forced': `tool_choice: {type: 'tool'}`; the API guarantees the call. Larger models reject it.
 *  - 'auto':   `tool_choice: {type: 'auto'}` plus an instruction to call the tool; accepted by every model.
 * Either way a response without the tool call is a failure.
 */
export type ToolChoiceMode = 'forced' | 'auto';

export interface ClaudeOptions {
  /** Default 'forced'. */
  toolChoice?: ToolChoiceMode;
  /**
   * Model for the passes with `input.final === true` ('' / absent: the regular model). It is asked
   * with 'auto' unless its id contains 'haiku' (then with `toolChoice`).
   */
  finalModel?: string;
}

/** Appended to the user message in 'auto' mode, where nothing else makes the model call the tool. */
// Stryker disable next-line StringLiteral: prose (prompt text); that it is sent is tested
const AUTO_INSTRUCTION = `Reply only by calling the ${BOARD_TOOL.name} tool, exactly once.`;

interface ResponseBlock {
  type?: unknown;
  name?: unknown;
  input?: unknown;
}

/**
 * Summarizes via one strict tool call (forced, or asked for: see `ToolChoiceMode`). Throws when
 * the model produced no usable tool call; the app layer then retries on the next tick.
 */
export class ClaudeSummarizer implements Summarizer {
  constructor(
    private readonly client: LlmClient,
    private readonly model: string,
    private readonly options: ClaudeOptions = {},
  ) {}

  async summarize(input: SummarizerInput): Promise<AiResult> {
    const { text, segmentIdByIndex } = buildUserMessage(input);
    const finalModel = input.final ? this.options.finalModel || undefined : undefined;
    const auto = this.options.toolChoice === 'auto' || (finalModel !== undefined && !finalModel.includes('haiku'));
    // No sampling parameters and no thinking budget: current models reject them.
    const response = await this.client.messages.create({
      model: finalModel ?? this.model,
      max_tokens: MAX_TOKENS,
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      tools: [BOARD_TOOL],
      tool_choice: auto ? { type: 'auto' } : { type: 'tool', name: BOARD_TOOL.name },
      messages: [{ role: 'user', content: auto ? `${text}\n\n${AUTO_INSTRUCTION}` : text }],
    });
    const stopReason: unknown = response?.stop_reason;
    if (stopReason === 'refusal' || stopReason === 'max_tokens') {
      throw new Error(`Claude returned no usable board update (stop_reason: ${stopReason})`);
    }
    const blocks: ResponseBlock[] | undefined = response?.content;
    const toolUse = blocks?.find((block) => block.type === 'tool_use' && block.name === BOARD_TOOL.name);
    if (!toolUse) throw new Error(`Claude response has no ${BOARD_TOOL.name} tool call`);
    return parseAiResult(toolUse.input, segmentIdByIndex);
  }
}

export interface LlmEnv {
  LLM_PROVIDER?: string;
  LLM_MODEL?: string;
  /** `forced` (default) | `auto`: see `ToolChoiceMode`. Larger models need `auto`. */
  LLM_TOOL_CHOICE?: string;
  /** Optional separate model for the final (closing) passes of a meeting. */
  LLM_FINAL_MODEL?: string;
  BEDROCK_REGION?: string;
  AWS_REGION?: string;
  ANTHROPIC_API_KEY?: string;
}

/**
 * Client limits: one call may take 60 s and is retried once, so a hanging model costs a
 * tick at most ~2 minutes (the tick worker's timeout must allow for that).
 */
const CLIENT_OPTIONS = { timeout: 60_000, maxRetries: 1 };

function toolChoiceOf(env: LlmEnv): ToolChoiceMode {
  const raw = env.LLM_TOOL_CHOICE || 'forced';
  if (raw !== 'forced' && raw !== 'auto') throw new Error(`Unknown LLM_TOOL_CHOICE "${raw}" (expected "forced" or "auto")`);
  return raw;
}

/**
 * Chooses the Claude provider (Amazon Bedrock by default, or the Anthropic API), the model id and
 * how the model is asked (`LLM_TOOL_CHOICE`, `LLM_FINAL_MODEL`; an empty value counts as unset).
 */
export function createLlmClient(env: LlmEnv): { client: LlmClient; model: string; options: Required<ClaudeOptions> } {
  const provider = env.LLM_PROVIDER || 'bedrock';
  const options = { toolChoice: toolChoiceOf(env), finalModel: env.LLM_FINAL_MODEL || '' };
  if (provider === 'bedrock') {
    return {
      client: new AnthropicBedrockMantle({ ...CLIENT_OPTIONS, awsRegion: env.BEDROCK_REGION || env.AWS_REGION }),
      model: env.LLM_MODEL || 'anthropic.claude-haiku-5-5',
      options,
    };
  }
  if (provider === 'anthropic') {
    if (!env.ANTHROPIC_API_KEY) throw new Error('LLM_PROVIDER=anthropic requires an Anthropic API key');
    return {
      client: new Anthropic({ ...CLIENT_OPTIONS, apiKey: env.ANTHROPIC_API_KEY }),
      model: env.LLM_MODEL || 'claude-haiku-5-5',
      options,
    };
  }
  throw new Error(`Unknown LLM_PROVIDER "${provider}" (expected "bedrock" or "anthropic")`);
}

/** The summarizer the environment asks for (see `createLlmClient`, which tests replace to supply a client of their own). */
export function createClaudeSummarizer(env: LlmEnv, makeClient: typeof createLlmClient = createLlmClient): ClaudeSummarizer {
  const { client, model, options } = makeClient(env);
  return new ClaudeSummarizer(client, model, options);
}
