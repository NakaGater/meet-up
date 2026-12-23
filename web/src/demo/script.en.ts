/**
 * The demo's meeting in English (fictional): not a translation of script.ts but the same meeting told as an
 * English-speaking product team would hold it. It has the same steps at the same times, doing the same to the
 * same cards (script.en.test.ts holds the two together).
 */
import type { DemoStep } from './script.js';

// Stryker disable all: demo content (data); what it turns into on the board is pinned by script.en.test.ts
export const DEMO_TITLE_EN = 'Release review';
/** The name the visitor edits under. */
export const DEMO_VISITOR_EN = 'You';

const LINE = 1500;
const THINK = 1100;

export const DEMO_SCRIPT_EN: DemoStep[] = [
  { wait: 700, at: 4, caption: 'The meeting has started. Notion is writing the transcript.', say: { speaker: 'Maya', text: 'Let’s get started. First up, we need to settle the release timing.' } },
  { wait: THINK, at: 9, caption: 'The AI has set up a topic.', ai: { ops: [{ op: 'add', kind: 'topic', text: 'Release timing', status: 'active', evidence: ['s1'] }] } },
  { wait: LINE, at: 31, caption: '', say: { speaker: 'Maya', text: 'Do we launch in every store in November, or pilot in five stores first and then roll out?' } },
  {
    wait: THINK,
    at: 38,
    caption: 'The question becomes an issue, and the proposals become options.',
    ai: {
      nextUp: 'When do we ship subscriptions?',
      ops: [
        { op: 'add', kind: 'issue', parentId: 'i1', text: 'When do we ship subscriptions?', optionMode: 'xor', evidence: ['s2'] },
        { op: 'add', kind: 'option', parentId: 'i2', text: 'Launch in all stores on November 24', speaker: 'Maya', evidence: ['s2'] },
        { op: 'add', kind: 'option', parentId: 'i2', text: 'Pilot in 5 stores, then roll out', speaker: 'Maya', evidence: ['s2'] },
      ],
    },
  },
  { wait: LINE, at: 74, caption: '', say: { speaker: 'Ben', text: 'If we launch everywhere at once, we’re in time for the holiday season.' } },
  { wait: 500, at: 96, caption: '', say: { speaker: 'Priya', text: 'My worry is that the payment integration tests won’t be finished.' } },
  {
    wait: THINK,
    at: 103,
    caption: 'Pros and cons line up under each option.',
    show: 'i6',
    ai: {
      ops: [
        { op: 'add', kind: 'pro', parentId: 'i3', text: 'In time for the holiday season', speaker: 'Ben', evidence: ['s3'] },
        { op: 'add', kind: 'con', parentId: 'i3', text: 'Payment integration tests may not finish', speaker: 'Priya', evidence: ['s4'] },
      ],
    },
  },
  { wait: LINE, at: 141, caption: '', say: { speaker: 'Priya', text: 'With a staged rollout, any bug only hits five stores.' } },
  { wait: 500, at: 163, caption: '', say: { speaker: 'Sam', text: 'We still haven’t decided which five stores, though.' } },
  {
    wait: THINK,
    at: 170,
    caption: 'What isn’t settled yet stays on as an open question.',
    show: 'i8',
    ai: {
      ops: [
        { op: 'add', kind: 'pro', parentId: 'i4', text: 'Bugs only affect 5 stores', speaker: 'Priya', evidence: ['s5'] },
        { op: 'add', kind: 'open_question', parentId: 'i2', text: 'Which 5 stores run the pilot?', speaker: 'Sam', evidence: ['s6'] },
      ],
    },
  },
  { wait: LINE, at: 214, caption: '', say: { speaker: 'Maya', text: 'OK, let’s do the staged rollout. Quality comes first.' } },
  {
    wait: THINK,
    at: 221,
    caption: 'The AI only proposes it as tentative. Only a person can make it a decision.',
    show: 'i2',
    ai: { nextUp: '', ops: [{ op: 'update', id: 'i2', fields: { status: 'tentative', chosen: 'i4', rationale: 'Quality comes first' }, evidence: ['s7'] }] },
    presence: { name: 'Maya', selection: 'i2' },
  },
  { wait: 2600, at: 236, caption: 'Maya pressed Confirm. The tentative decision is now decided.', confirm: { editor: 'Maya', id: 'i2' }, presence: { name: 'Maya', selection: '' } },
  { wait: 1900, at: 252, caption: '', say: { speaker: 'Priya', text: 'I’ll take picking the five stores. You’ll have the list by Friday.' } },
  {
    wait: THINK,
    at: 259,
    caption: 'Action items come with an owner and a due date.',
    show: 'i9',
    ai: { ops: [{ op: 'add', kind: 'action_item', parentId: 'i2', text: 'Pick the 5 pilot stores', owner: 'Priya', due: 'Friday', evidence: ['s8'] }] },
  },
  { wait: LINE, at: 298, caption: '', say: { speaker: 'Maya', text: 'Next topic: the announcement. Email or an app notification?' } },
  {
    wait: THINK,
    at: 305,
    caption: 'On to the next topic. The board keeps up with the meeting.',
    show: 'i11',
    ai: {
      nextUp: 'How do we announce it?',
      ops: [
        { op: 'update', id: 'i1', fields: { status: 'done' } },
        { op: 'add', kind: 'topic', text: 'Announcement', status: 'active', evidence: ['s9'] },
        { op: 'add', kind: 'issue', parentId: 'i10', text: 'How do we announce it?', optionMode: 'any', evidence: ['s9'] },
        { op: 'add', kind: 'option', parentId: 'i11', text: 'Email all existing members', evidence: ['s9'] },
        { op: 'add', kind: 'option', parentId: 'i11', text: 'Push a first-order discount in the app', evidence: ['s9'] },
      ],
    },
  },
  { wait: LINE, at: 341, caption: '', say: { speaker: 'Elena', text: 'Push notifications get opened far more. Let’s do both.' } },
  {
    wait: THINK,
    at: 348,
    caption: 'Nobody has confirmed this one yet. Try pressing Confirm.',
    show: 'i11',
    ai: {
      nextUp: '',
      ops: [
        { op: 'add', kind: 'pro', parentId: 'i13', text: 'High open rate', speaker: 'Elena', evidence: ['s10'] },
        { op: 'update', id: 'i11', fields: { status: 'tentative', chosen: 'i12,i13', rationale: 'Combine email and app notifications' }, evidence: ['s10'] },
      ],
    },
  },
];
