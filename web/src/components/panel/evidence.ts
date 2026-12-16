/** Links between cards and the utterances they were derived from (pure). */
import { visibleCards, type BoardModel } from '../../model.js';

/** Utterances behind the selected cards. */
export function selectedEvidence(model: BoardModel): Set<string> {
  return new Set([...model.selection].flatMap((id) => model.node(id)?.item.evidence ?? []));
}

/** Utterances at least one visible card cites. */
export function citedSegments(model: BoardModel): Set<string> {
  return new Set(visibleCards(model.view).flatMap((item) => item.evidence));
}

/** The visible cards derived from an utterance. */
export function cardsCiting(model: BoardModel, sourceId: string): string[] {
  return visibleCards(model.view)
    .filter((item) => item.evidence.includes(sourceId))
    .map((item) => item.id);
}
