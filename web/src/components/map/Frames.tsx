/**
 * The frames of the map: one per topic (title above the outline) and one per issue (header, room for the option
 * columns, decision footer). Zoomed far out, an issue shows its "question and outcome" plate instead of detail.
 */
import type { JSX } from 'preact';
import type { BoardItem } from '../../../../src/core/types.js';
import type { TreeNode } from '../../../../src/core/view.js';
import { statusLabel } from '../../labels.js';
import type { Layout, Rect } from '../../map/layout.js';
import type { LevelOfDetail } from '../../map/viewport.js';
import { decisionText } from '../../model.js';
import { DecisionFooter, IssueHeader } from '../cards/Issue.js';
import { TopicHeader } from '../cards/Topic.js';
import type { Ctx } from '../ctx.js';
import { CheckIcon, SparkIcon } from '../icons.js';
import { C } from './cls.js';
import type { MapEnv } from './env.js';
import { Measured, type Report } from './Measured.js';
import { t } from '../../i18n/lang.js';

/** CSS box of a world rectangle. */
export function boxStyle(rect: Rect): { transform: string; width: string; height: string } {
  return { transform: `translate(${rect.x}px,${rect.y}px)`, width: `${rect.w}px`, height: `${rect.h}px` };
}

const OUTCOME_ICON: Partial<Record<BoardItem['status'], JSX.Element>> = { decided: CheckIcon, tentative: SparkIcon };

/** What an issue comes down to, readable from far away: state, question, and the decision or how many options are open. */
export function Plate({ item, ctx }: { item: BoardItem; ctx: Ctx }): JSX.Element {
  const icon = OUTCOME_ICON[item.status];
  const options = (ctx.model.node(item.id) as TreeNode).children.filter((child) => child.item.kind === 'option').length;
  return (
    <div class={C.plate}>
      <div role="group" aria-label={t().map.plate}>
        <span class={C.status} data-status={item.status}>
          {statusLabel('issue', item.status)}
        </span>
        <b>{item.text}</b>
        {icon ? (
          <span class={C.outcome} data-status={item.status}>
            {icon}
            {decisionText(ctx.model, item)}
          </span>
        ) : (
          <span class={C.outcome}>{t().map.considering(options)}</span>
        )}
      </div>
    </div>
  );
}

export interface FramesProps {
  ctx: Ctx;
  layout: Layout;
  env: MapEnv;
  lod: LevelOfDetail;
  /** Frame a dragged card would be re-parented to ('' none). */
  dropId: string | undefined;
  reportHeader: Report;
  reportFooter: Report;
  onSelect: (id: string, event: MouseEvent) => void;
}

export function Frames({ ctx, layout, env, lod, dropId, reportHeader, reportFooter, onSelect }: FramesProps): JSX.Element {
  const { byId } = ctx.model.view;
  return (
    <div class={C.frames}>
      {layout.frames.map((frame) => {
        const item = byId.get(frame.id);
        return (
          <div key={frame.id} class={C.topic} role="group" aria-label={t().map.topicFrame(item?.text ?? t().map.unassigned)} data-status={item?.status} data-drop={frame.id === dropId} style={boxStyle(frame)}>
            <div class={C.topicHead}>{item ? <TopicHeader item={item} ctx={ctx} onSelect={(event) => onSelect(item.id, event)} /> : <h2 class={C.title}>{t().map.unassigned}</h2>}</div>
          </div>
        );
      })}
      {layout.issues.map((issue) => {
        const item = byId.get(issue.id) as BoardItem;
        return (
          <div key={issue.id} class={C.issue} role="group" aria-label={t().map.issueFrame(item.text)} data-status={item.status} data-drop={issue.id === dropId} data-bracket={issue.bracket !== null} style={boxStyle(issue)}>
            <Measured env={env} id={issue.id} report={reportHeader} class={C.issueHead}>
              <IssueHeader item={item} ctx={ctx} onSelect={(event) => onSelect(item.id, event)} />
            </Measured>
            <Measured env={env} id={issue.id} report={reportFooter} class={C.issueFoot} style={{ top: `${issue.footer.y - issue.y}px` }}>
              <DecisionFooter item={item} ctx={ctx} />
            </Measured>
            {lod === 'plate' && <Plate item={item} ctx={ctx} />}
          </div>
        );
      })}
    </div>
  );
}
