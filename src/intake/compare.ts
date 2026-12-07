import { distance } from '../capture/schema.js';
import type { Analysis } from '../localize/events.js';
import type { ComparisonReport, ComparisonRow, DeskState } from './types.js';
import { digest } from './hash.js';

/**
 * 同口径对照：把值班台当前候选谱系与一份（通常是完整材料的）一次性 evaluate 结果对齐。
 * 两侧使用同一 profile 与同一检测/定位管线，只比较身份、状态、位置与合并视图。
 */
export function compareWithAnalysis(state: DeskState, analysis: Analysis,
                                    toleranceMeters = 1): ComparisonReport {
  const rows: ComparisonRow[] = [];
  const referencedEvents = new Set<string>();

  for (const candidate of state.candidates) {
    if (candidate.state === 'merged') continue;
    const eventRows = candidate.eventIds.map(eventId => {
      const event = analysis.events.find(row => row.id === eventId);
      if (event) referencedEvents.add(event.id);
      const best = event?.position.best ?? null;
      return {
        eventId,
        found: Boolean(event),
        status: event?.position.status ?? 'missing',
        x: best?.x ?? null,
        y: best?.y ?? null,
        rms: best?.rms ?? null,
      };
    });

    let episode: ComparisonRow['episode'] = null;
    const own = new Set(candidate.eventIds);
    const matchedEpisode = analysis.episodes.find(ep => ep.events.some(id => own.has(id)));
    if (matchedEpisode?.center) {
      episode = { id: matchedEpisode.id, state: matchedEpisode.state,
        x: matchedEpisode.center.x, y: matchedEpisode.center.y };
    }

    const located = eventRows.filter(row => row.found && row.x !== null && row.y !== null);
    const referencePoint = episode ? { x: episode.x!, y: episode.y! }
      : located.length ? { x: located[0].x!, y: located[0].y! } : candidate.position;
    const positionDistance = candidate.position && referencePoint
      ? distance(candidate.position, referencePoint) : null;
    // 已定位候选要求位置在同口径容差内；证据不足候选只要求两侧身份与“未定位”状态对齐。
    const statusAligned = eventRows.every(row => row.found)
      && eventRows.every(row => (candidate.position ? row.status === 'located' : row.status !== 'located'));
    const agrees = statusAligned && (positionDistance === null
      ? candidate.position === null && referencePoint === null
      : positionDistance <= toleranceMeters);
    const mergeMatchesEpisode = candidate.links.length === 0
      ? true
      : Boolean(matchedEpisode) && candidate.eventIds.every(id => matchedEpisode!.events.includes(id));

    rows.push({
      candidateId: candidate.id,
      state: candidate.state,
      frozenId: candidate.frozenId,
      eventRows,
      episode,
      positionDistance,
      agrees,
      mergeMatchesEpisode: Boolean(mergeMatchesEpisode),
    });
  }

  const oneShotEvents = analysis.events.map(event => ({
    id: event.id,
    status: event.position.status,
    x: event.position.best?.x ?? null,
    y: event.position.best?.y ?? null,
  }));
  const unmatchedOneShotEvents = analysis.events
    .map(event => event.id)
    .filter(id => !referencedEvents.has(id));

  return {
    source: analysis.source,
    profileHash: state.profileHash,
    toleranceMeters,
    rows,
    unmatchedOneShotEvents,
    oneShotEvents,
    summary: {
      candidates: rows.length,
      matched: rows.filter(row => row.eventRows.every(event => event.found)).length,
      agreeing: rows.filter(row => row.agrees).length,
      frozen: rows.filter(row => row.frozenId).length,
      mergeEquivalent: rows.filter(row => row.mergeMatchesEpisode).length,
      unmatched: unmatchedOneShotEvents.length,
    },
  };
}

export function chainValid(state: DeskState): boolean {
  let previous = '';
  for (const entry of state.log) {
    if (entry.prevHash !== previous) return false;
    const { hash: _hash, ...body } = entry;
    if (digest(body) !== entry.hash) return false;
    previous = entry.hash;
  }
  return state.chainHead === previous;
}
