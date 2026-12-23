/**
 * The relations of the map as SVG. Each type has its own look (web/styles.css): 対立 a red zigzag with a bolt
 * badge and arrows at both ends, 支持 green, ブロック amber dashed, 派生 grey dotted, 応答 thin blue. Every relation
 * is a button named by what it says (「対立：A ⇄ B」); the 排反 / 両立可 brackets above option groups are decoration
 * (the issue header says the same in words; `BracketLabels` puts the words on the bracket).
 */
import type { JSX, VNode } from 'preact';
import { useState } from 'preact/hooks';
import type { BoardView } from '../../../../src/core/view.js';
import { OPTION_MODE_LABEL } from '../../labels.js';
import type { BracketPath, EdgePath } from '../../map/edges.js';
import type { Point, Rect } from '../../map/layout.js';
import { cached, forgetExcept, type Cached } from './cache.js';
import { C } from './cls.js';
import { LINK_TYPES, linkLabel, linkSentence } from './links.js';
import { t } from '../../i18n/lang.js';

/** The arrowhead of a relation type is a marker in `<defs>`; web/styles.css puts it on the line (`.map-edge[data-type]`). */
export const arrowId = (type: string): string => `map-arrow-${type}`;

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

/** One relation: a button named by what it says, with its picture (none while it is far off screen: `edge.d` is empty). */
interface EdgeViewProps {
  edge: EdgePath;
  name: string;
  sentence: string;
  emphasised: boolean;
  pressed: boolean;
  onPick: (id: string) => void;
}

function EdgeView({ edge, name, sentence, emphasised, pressed, onPick }: EdgeViewProps): JSX.Element {
  return (
    <g
      class={C.edge}
      role="button"
      tabindex={0}
      aria-label={t().map.edge(name, sentence)}
      aria-pressed={pressed}
      data-type={edge.linkType}
      data-arc={edge.crossTopic}
      data-emphasis={emphasised}
      onClick={() => onPick(edge.id)}
      /* The details take the focus: the key that opened them must not go on to press the button it lands on. */
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onPick(edge.id);
      }}
    >
      {edge.d !== '' && (
        <>
          <path class={C.hit} d={edge.d} />
          <path class={C.line} d={edge.d} />
          <g transform={`translate(${edge.labelPoint.x},${edge.labelPoint.y})`}>
            {edge.linkType === 'opposes' && !emphasised ? (
              <g class={C.bolt} role="img" aria-label={t().map.opposeMark}>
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
        </>
      )}
    </g>
  );
}

/** The dot or plus at the end of each leg of a bracket. */
// Stryker disable next-line ArrowFunction: decoration of an aria-hidden bracket (see the marks below)
const BracketMarks = ({ marks }: { marks: Point[] }): JSX.Element => (
  <>
    {
      // Stryker disable next-line ArrowFunction: the end marks of an aria-hidden bracket are decoration; the words on the bracket are what is tested
      marks.map((mark) => <circle cx={mark.x} cy={mark.y} r="3" />)
    }
  </>
);

export function Edges({ view, routes, brackets, selection, picked, rubber, marquee, onPick }: EdgesProps): JSX.Element {
  // A relation is drawn again only when something it shows changed: moving one card redraws the relations of that card.
  const [drawn] = useState(() => new Map<string, Cached<VNode>>());
  const lines = routes.map((edge) => {
    const name = linkLabel(edge.linkType);
    const sentence = linkSentence(view, edge);
    const emphasised = picked === edge.id || selection.has(edge.from) || selection.has(edge.to);
    const pressed = picked === edge.id;
    return cached(drawn, edge.id, [edge.d, edge.labelPoint.x, edge.labelPoint.y, edge.linkType, edge.crossTopic, name, sentence, emphasised, pressed], () => (
      <EdgeView key={edge.id} edge={edge} name={name} sentence={sentence} emphasised={emphasised} pressed={pressed} onPick={onPick} />
    ));
  });
  // Stryker disable next-line ArrowFunction,CallExpression: equivalent, which entries are kept decides only how soon a redraw may reuse them, never what is drawn
  forgetExcept(drawn, new Set(routes.map((edge) => edge.id)));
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
          <BracketMarks marks={bracket.marks} />
        </g>
      ))}
      {lines}
      {rubber && <line class={C.rubber} role="img" aria-label={t().map.rubber} x1={rubber[0].x} y1={rubber[0].y} x2={rubber[1].x} y2={rubber[1].y} />}
      {marquee && <rect class={C.marquee} role="img" aria-label={t().map.marquee} x={marquee.x} y={marquee.y} width={marquee.w} height={marquee.h} />}
    </svg>
  );
}
