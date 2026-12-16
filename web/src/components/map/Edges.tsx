/**
 * The relations of the map as SVG. Each type has its own look (web/styles.css): 対立 a red zigzag with a bolt
 * badge and arrows at both ends, 支持 green, ブロック amber dashed, 派生 grey dotted, 応答 thin blue. Every relation
 * is a button named by what it says (「対立：A ⇄ B」); the 排反 / 両立可 brackets above option groups are decoration
 * (the issue header says the same in words; `BracketLabels` puts the words on the bracket).
 */
import type { JSX } from 'preact';
import type { BoardView } from '../../../../src/core/view.js';
import { OPTION_MODE_LABEL } from '../../labels.js';
import type { BracketPath, EdgePath } from '../../map/edges.js';
import type { Point, Rect } from '../../map/layout.js';
import { C } from './cls.js';
import { LINK_TYPES, linkLabel, linkSentence } from './links.js';

export const arrowId = (type: string): string => `map-arrow-${type}`;
const arrow = (type: string): string => `url(#${arrowId(type)})`;

export interface EdgesProps {
  view: BoardView;
  routes: EdgePath[];
  brackets: BracketPath[];
  /** Selected cards: their relations are emphasised. */
  selection: ReadonlySet<string>;
  /** The relation whose details are open ('' none). */
  picked: string;
  /** Line being drawn by the connector tool (world coordinates). */
  rubber: readonly [Point, Point] | undefined;
  /** Selection rectangle being dragged (world coordinates). */
  marquee: Rect | undefined;
  onPick: (id: string) => void;
}

/** The words on each bracket (HTML chips above the lines, so they size themselves). */
export function BracketLabels({ brackets }: { brackets: BracketPath[] }): JSX.Element {
  return (
    <div class={C.bracketLabels} aria-hidden="true">
      {brackets.map((bracket) => (
        <span key={bracket.issueId} class={C.chip} data-mode={bracket.mode} style={{ transform: `translate(${bracket.labelPoint.x}px,${bracket.labelPoint.y}px)` }}>
          {OPTION_MODE_LABEL[bracket.mode]}
        </span>
      ))}
    </div>
  );
}

export function Edges({ view, routes, brackets, selection, picked, rubber, marquee, onPick }: EdgesProps): JSX.Element {
  /** The details take the focus: the key that opened them must not go on to press the button it lands on. */
  const open = (event: KeyboardEvent, id: string): void => {
    event.preventDefault();
    onPick(id);
  };
  return (
    <svg class={C.edges} width="1" height="1">
      <defs>
        {LINK_TYPES.map(([type]) => (
          <marker id={arrowId(type)} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M1,1 L9,5 L1,9 z" data-type={type} />
          </marker>
        ))}
      </defs>
      {brackets.map((bracket) => (
        <g key={bracket.issueId} class={C.bracket} data-mode={bracket.mode} aria-hidden="true">
          <path d={bracket.d} />
          {bracket.marks.map((mark) => (
            <circle cx={mark.x} cy={mark.y} r="3" />
          ))}
        </g>
      ))}
      {routes.map((edge) => {
        const name = linkLabel(edge.linkType);
        const emphasised = picked === edge.id || selection.has(edge.from) || selection.has(edge.to);
        return (
          <g
            key={edge.id}
            class={C.edge}
            role="button"
            tabindex={0}
            aria-label={`${name}：${linkSentence(view, edge)}`}
            aria-pressed={picked === edge.id}
            data-type={edge.linkType}
            data-arc={edge.crossTopic}
            data-emphasis={emphasised}
            onClick={() => onPick(edge.id)}
            onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && open(event, edge.id)}
          >
            <path class={C.hit} d={edge.d} />
            <path class={C.line} d={edge.d} marker-end={arrow(edge.linkType)} marker-start={edge.linkType === 'opposes' ? arrow(edge.linkType) : undefined} />
            <g transform={`translate(${edge.labelPoint.x},${edge.labelPoint.y})`}>
              {edge.linkType === 'opposes' && !emphasised ? (
                <g class={C.bolt}>
                  <circle r="11" />
                  <path d="M1,-7 L-4,1 H0 L-1,7 L4,-1 H0z" />
                </g>
              ) : (
                (edge.crossTopic || emphasised) && (
                  <text class={C.label} text-anchor="middle" dominant-baseline="central">
                    {name}
                  </text>
                )
              )}
            </g>
          </g>
        );
      })}
      {rubber && <path class={C.rubber} data-part="rubber" d={`M${rubber[0].x},${rubber[0].y} L${rubber[1].x},${rubber[1].y}`} />}
      {marquee && <rect class={C.marquee} data-part="marquee" x={marquee.x} y={marquee.y} width={marquee.w} height={marquee.h} />}
    </svg>
  );
}
