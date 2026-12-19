/**
 * The World of a scenario: one per scenario, so that scenarios are independent and can run alone or in any order.
 * It owns the scenario's browser contexts (through e2e's `Env`, which fails the scenario on console errors,
 * uncaught exceptions, JavaScript dialogs and server-side errors) and remembers what the steps need to talk
 * about: the meeting under test, the participants' pages by name, a scratch memory for values read earlier.
 */
import { World, type IWorldOptions } from '@cucumber/cucumber';
import type { Page } from '../../e2e/harness.js';
import { check } from '../../e2e/harness.js';
import { Env, type Huddle, type Meeting } from '../../e2e/world.js';

export class MeetUpWorld extends World {
  env!: Env;
  /** The meeting under test (a Notion meeting note whose board link was posted, or a Slack huddle's board). */
  meeting?: Meeting;
  /** Meetings by the name the feature gave them (for scenarios with more than one). */
  readonly meetings = new Map<string, Meeting>();
  /** The Slack huddle under test (its board is a meeting too). */
  huddle?: Huddle;
  /** The pages of the participants, by the name of the person (or the handle the opening step gave). */
  readonly pages = new Map<string, Page>();
  /** The note the last "recording started" step made: not yet announced to the app. */
  note?: { pageId: string; blockId: string; title: string };
  /** Values that a step read and a later step compares against. */
  readonly memory = new Map<string, unknown>();
  /** Things to shut down after the scenario (extra servers, ...). */
  readonly cleanups: Array<() => Promise<void>> = [];

  constructor(options: IWorldOptions) {
    super(options);
  }

  /** The board a participant opens: the Slack huddle's when the scenario is about a huddle, else the Notion meeting's. */
  get target(): { url: string; meetingId: string; key: string } {
    const board = this.huddle ?? this.meeting;
    check(board, 'a meeting or a huddle has been started in this scenario');
    return board;
  }

  /** The meeting under test; fails with a clear message when the scenario has not started one. */
  get current(): Meeting {
    check(this.meeting, 'a meeting has been started in this scenario');
    return this.meeting;
  }

  /** The page of the named participant. */
  page(name: string): Page {
    const page = this.pages.get(name);
    check(page, `${name} has the board open (opened: ${[...this.pages.keys()].join(', ') || 'nobody'})`);
    return page;
  }

  remember<T>(key: string, value: T): T {
    this.memory.set(key, value);
    return value;
  }

  recall<T>(key: string): T {
    check(this.memory.has(key), `"${key}" was remembered by an earlier step`);
    return this.memory.get(key) as T;
  }
}
