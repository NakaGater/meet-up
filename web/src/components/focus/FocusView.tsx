/**
 * フォーカス: one issue, large — for the shared screen. Shows the issue under discussion (or the one pinned by
 * hand), its options side by side with the reasons for and against, and next to it the topic's time against
 * its time-box, what to decide next, and the open checks and hints of this topic.
 */
import type { JSX } from 'preact';
import { useRef } from 'preact/hooks';
import type { BoardItem, ItemKind } from '../../../../src/core/types.js';
import type { TreeNode } from '../../../../src/core/view.js';
import { KIND_LABEL } from '../../labels.js';
import { standing, visibleCards } from '../../model.js';
import { topicSeconds } from '../../time.js';
import { Card, KIND_ICON } from '../cards/Card.js';
import { DecisionFooter, IssueHeader } from '../cards/Issue.js';
import { TopicTime } from '../cards/Topic.js';
import { Summary } from '../summary/Summary.js';
import type { Ctx, ViewProps } from '../ctx.js';
import { ArrowIcon, ClockIcon, InboxIcon, PinIcon } from '../icons.js';
import { AddForm, CHILD_KINDS } from '../outline/AddForm.js';
import { tally } from '../outline/groups.js';
import { NudgeList } from '../panel/NudgeList.js';
import { activeTopic, focusIssue, liveIssue, nudgesWithin, topicOf } from './focus.js';
import { Button } from '../../ui/Button.js';

const SIDES = ['pro', 'con'] as const satisfies readonly ItemKind[];

function Rows({ nodes, ctx }: { nodes: TreeNode[]; ctx: Ctx }): JSX.Element {
  return (
    <ul class="orows">
      {nodes.map((node) => (
        <li key={node.item.id}>
          <Card item={node.item} ctx={ctx} layout="row" editHint />
        </li>
      ))}
    </ul>
  );
}

function Option({ node, ctx, onClose }: { node: TreeNode; ctx: Ctx; onClose: () => void }): JSX.Element {
  const { item } = node;
  return (
    <section class="fopt" data-standing={standing(ctx.model, item)} data-confidence={item.confidence} aria-label={`選択肢 ${ctx.model.letterOf(item.id)}`}>
      <Card item={item} ctx={ctx} layout="row" editHint />
      {SIDES.map((side) => {
        const list = node.children.filter((child) => child.item.kind === side);
        return (
          <div class="fpc" key={side} role="group" aria-label={KIND_LABEL[side]}>
            <h3 data-kind={side}>
              {KIND_ICON[side]}
              {KIND_LABEL[side]}
              <span>{list.length}</span>
            </h3>
            <Rows nodes={list} ctx={ctx} />
            <p class="none">{list.length === 0 ? 'まだ出ていません' : null}</p>
          </div>
        );
      })}
      <Rows nodes={node.children.filter((child) => !SIDES.includes(child.item.kind as 'pro'))} ctx={ctx} />
      <AddForm ctx={ctx} parentId={item.id} kinds={SIDES} label={`「${item.text}」に追加`} onClose={onClose} />
    </section>
  );
}

function IssuePane({ issue, ctx, onClose }: { issue: BoardItem; ctx: Ctx; onClose: () => void }): JSX.Element {
  const children = (ctx.model.node(issue.id) as TreeNode).children;
  return (
    <section class="fissue" aria-label={`論点 ${ctx.model.numberOf(issue.id)}`}>
      <IssueHeader item={issue} ctx={ctx} />
      <DecisionFooter item={issue} ctx={ctx} />
      <div class="fopts">
        {children
          .filter((child) => child.item.kind === 'option')
          .map((child) => (
            <Option key={child.item.id} node={child} ctx={ctx} onClose={onClose} />
          ))}
      </div>
      <Rows nodes={children.filter((child) => child.item.kind !== 'option')} ctx={ctx} />
      <AddForm ctx={ctx} parentId={issue.id} kinds={CHILD_KINDS.issue as readonly ItemKind[]} label={`「${issue.text}」に追加`} onClose={onClose} />
    </section>
  );
}

export function FocusView({ ctx, ui }: ViewProps): JSX.Element {
  const { model, store } = ctx;
  const pin = store.getState().focusPin;
  const live = liveIssue(model);
  const issue = focusIssue(model, pin);
  const topic = (issue && topicOf(model, issue.id)) ?? activeTopic(model);
  const counts = tally(model.view);
  const hints = nudgesWithin(model, topic);
  const main = useRef<HTMLDivElement>(null);
  /** Keyboard focus stays on the shared screen's main area when an add form goes away. */
  const refocus = (): void => (main.current as HTMLDivElement).focus({ preventScroll: true });
  return (
    <div class="focus">
      <div class="fmain" ref={main} tabIndex={-1}>
        <nav class="ftabs" aria-label="論点の切り替え">
          {visibleCards(model.view)
            .filter((item) => item.kind === 'issue')
            .map((item) => (
              <button type="button" key={item.id} title={item.text} aria-current={item === issue} onClick={() => store.pinFocus(item.id)}>
                <span class="st" data-status={item.status} />
                論点 {model.numberOf(item.id)}
                <em>{item === live ? 'いま' : ''}</em>
              </button>
            ))}
          <Button variant="ghost" title="固定を外し、いま議論中の論点を自動で表示します" aria-pressed={pin === ''} onClick={() => store.pinFocus('')}>
            {PinIcon}
            議論を自動で追う
          </Button>
        </nav>
        {topic && (
          <p class="feye">
            議題 {model.numberOf(topic.id)} ・ {topic.text}
          </p>
        )}
        {issue ? <IssuePane issue={issue} ctx={ctx} onClose={refocus} /> : <p class="fempty">まだ論点が出ていません。話し始めると、ここに「いま決めようとしていること」が出ます。</p>}
      </div>
      <aside class="frail" aria-label="進行の補助">
        <Summary ctx={ctx} />
        {topic && (
          <section aria-label="議題の時間">
            <h3>
              {ClockIcon}
              議題の時間
            </h3>
            <TopicTime item={topic} ctx={ctx} />
            {topic.plannedMinutes > 0 && <progress class="fbar" aria-label="予定時間に対する経過" value={topicSeconds(topic, model.now)} max={topic.plannedMinutes * 60} />}
          </section>
        )}
        {model.meeting.nextUp && (
          <section class="fnext" aria-label="次に決めるべきこと">
            <h3>
              {ArrowIcon}
              次に決めるべきこと
            </h3>
            <p>{model.meeting.nextUp}</p>
          </section>
        )}
        {hints.length > 0 && (
          <section aria-label="確認待ちと進行のヒント">
            <h3>
              {InboxIcon}
              確認待ちと進行のヒント
            </h3>
            <NudgeList nudges={hints} ctx={ctx} ui={ui} />
          </section>
        )}
        <ul class="fcount" aria-label="ここまでの集計">
          <li>
            <b>{counts.decided}</b>決定
          </li>
          <li>
            <b>{counts.open + counts.tentative}</b>未決
          </li>
          <li>
            <b>{counts.actions}</b>アクション
          </li>
        </ul>
      </aside>
    </div>
  );
}
