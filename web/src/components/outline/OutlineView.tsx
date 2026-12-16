/**
 * アウトライン: the board as a document — per topic what was decided, what is still being discussed, open
 * questions, actions, premises and risks, parking lot. Everything is the same card as on the map, so it can
 * be confirmed, edited, deleted and restored here; this is the default view on phones.
 */
import type { JSX } from 'preact';
import type { ItemKind } from '../../../../src/core/types.js';
import type { TreeNode } from '../../../../src/core/view.js';
import { useReveal } from '../../hooks.js';
import { KIND_LABEL } from '../../labels.js';
import { formatDate } from '../../time.js';
import { Card } from '../cards/Card.js';
import { Summary } from '../summary/Summary.js';
import { DecisionFooter, IssueHeader } from '../cards/Issue.js';
import { TopicHeader } from '../cards/Topic.js';
import type { Ctx, ViewProps } from '../ctx.js';
import { CopyIcon } from '../icons.js';
import { AddForm } from './AddForm.js';
import { group, tally } from './groups.js';

/** What can be added under a card of each kind. */
const CHILD_KINDS: Partial<Record<ItemKind, readonly ItemKind[]>> = {
  topic: ['issue', 'open_question', 'action_item', 'fact', 'risk', 'parking', 'note'],
  issue: ['option', 'fact', 'risk', 'open_question', 'action_item'],
  option: ['pro', 'con'],
};
const ROOT_KINDS: readonly ItemKind[] = ['topic', 'issue', 'open_question', 'action_item', 'parking', 'note'];

interface NodeProps {
  node: TreeNode;
  ctx: Ctx;
}

function Add({ node, ctx }: NodeProps): JSX.Element | false {
  const kinds = CHILD_KINDS[node.item.kind];
  return kinds !== undefined && <AddForm ctx={ctx} parentId={node.item.id} kinds={kinds} label={`「${node.item.text}」に追加`} />;
}

function Nodes({ nodes, ctx }: { nodes: TreeNode[]; ctx: Ctx }): JSX.Element {
  return (
    <>
      {nodes.map((node) => (
        <li key={node.item.id}>{node.item.kind === 'issue' ? <IssueBlock node={node} ctx={ctx} /> : <Row node={node} ctx={ctx} />}</li>
      ))}
    </>
  );
}

function Row({ node, ctx }: NodeProps): JSX.Element {
  return (
    <>
      <Card item={node.item} ctx={ctx} layout="row" />
      <ul class="oargs">
        <Nodes nodes={node.children} ctx={ctx} />
      </ul>
      <Add node={node} ctx={ctx} />
    </>
  );
}

function IssueBlock({ node, ctx }: NodeProps): JSX.Element {
  const { item } = node;
  return (
    <section class="oissue" data-id={item.id} data-status={item.status} aria-label={`論点 ${ctx.model.numberOf(item.id)}：${item.text}`}>
      <IssueHeader item={item} ctx={ctx} />
      <DecisionFooter item={item} ctx={ctx} />
      <details open={item.status !== 'decided'}>
        <summary>選択肢と根拠（{node.children.length}）</summary>
        <ul class="oopts">
          <Nodes nodes={node.children} ctx={ctx} />
        </ul>
        <Add node={node} ctx={ctx} />
      </details>
    </section>
  );
}

function Sections({ nodes, ctx }: { nodes: TreeNode[]; ctx: Ctx }): JSX.Element {
  return (
    <>
      {group(nodes).map((section) => (
        <div key={section.key} role="group" aria-label={section.label}>
          <h3 class="oh" data-kind={section.tone}>
            {section.label}
            <span>{section.nodes.length}</span>
          </h3>
          <ul class="orows">
            <Nodes nodes={section.nodes} ctx={ctx} />
          </ul>
        </div>
      ))}
    </>
  );
}

export function OutlineView({ ctx, ui }: ViewProps): JSX.Element {
  const { model, store } = ctx;
  const { meeting, view } = model;
  const scroller = useReveal<HTMLDivElement>([...model.selection][0]);
  const counts = tally(view);
  const deleted = model.items.filter((item) => item.deleted && item.kind !== 'link');
  return (
    <div class="outline" ref={scroller}>
      <div class="ocol">
        <header class="ohead">
          <div>
            <h1>{meeting.title}</h1>
            <p>
              {formatDate(meeting.createdAt)} ・ 決定 {counts.decided} / 仮決定 {counts.tentative} / 未決 {counts.open} / アクション {counts.actions}
            </p>
          </div>
          <button type="button" class="btn" data-tone="primary" onClick={ui.copyMarkdown}>
            {CopyIcon}
            Markdown をコピー
          </button>
        </header>
        <Summary ctx={ctx} />
        <p class="fempty">{view.topics.length + view.unassigned.length === 0 ? 'まだ内容がありません。会議が始まると、ここに論点や決定が並びます。' : null}</p>
        {view.topics.map((topic) => (
          <section class="otopic" key={topic.item.id} data-id={topic.item.id} aria-label={`議題 ${model.numberOf(topic.item.id)}：${topic.item.text}`}>
            <TopicHeader item={topic.item} ctx={ctx} />
            <Sections nodes={topic.children} ctx={ctx} />
            <Add node={topic} ctx={ctx} />
          </section>
        ))}
        {view.unassigned.length > 0 && (
          <section class="otopic" data-plain aria-label="議題に属さない項目">
            <header class="th">
              <h2 class="tti">議題に属さない項目</h2>
            </header>
            <Sections nodes={view.unassigned} ctx={ctx} />
          </section>
        )}
        <AddForm ctx={ctx} parentId="" kinds={ROOT_KINDS} label="議題やカードを追加" />
        {deleted.length > 0 && (
          <details class="odeleted">
            <summary>削除済み（{deleted.length}）</summary>
            <ul>
              {deleted.map((item) => (
                <li key={item.id}>
                  <span>{KIND_LABEL[item.kind]}</span>
                  <p>{item.text}</p>
                  <button type="button" class="btn" disabled={model.replaying} onClick={() => void store.execute({ op: 'restore', id: item.id, baseVersion: item.version })}>
                    復元
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}
