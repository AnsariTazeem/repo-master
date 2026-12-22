import { ArrowLeft, Map as MapIcon } from 'lucide-react';
import { useRef, type RefObject } from 'react';
import type { ReportTab, WorkspaceActions } from '../store.ts';

/** The map is a sibling of the report, not a new history entry. */
export function useReviewNavigation(actions: Pick<WorkspaceActions, 'focusOnMap' | 'setReviewSurface'>, reportTab: ReportTab) {
  const mapToggle = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const exploreMap = (path?: string) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (path) actions.focusOnMap(path);
    else actions.setReviewSurface('map');
    requestAnimationFrame(() => mapToggle.current?.focus());
  };
  const backToReport = () => {
    actions.setReviewSurface('report');
    requestAnimationFrame(() => {
      const previous = returnFocus.current;
      if (previous?.isConnected && previous.offsetWidth) previous.focus();
      else document.getElementById(`report-${reportTab}-tab`)?.focus();
      returnFocus.current = null;
    });
  };
  return { mapToggle, exploreMap, backToReport };
}

interface ReviewHeaderProps {
  number: number;
  title?: string;
  repositoryId?: string;
  reviewing: boolean;
  mapToggle: RefObject<HTMLButtonElement | null>;
  onToggle(): void;
  onReturn(): void;
  onAsk?: () => void;
}

export function ReviewHeader({ number, title, repositoryId, reviewing, mapToggle, onToggle, onReturn, onAsk }: ReviewHeaderProps) {
  return (
    <div className="review-header">
      <div className="review-identity">
        <div className="review-kicker">
          {repositoryId && <><button type="button" className="review-repo" aria-label={`Return to ${repositoryId} repository`} onClick={onReturn}>{repositoryId.split('/').pop()}</button><span aria-hidden="true"> / </span></>}
          Merged PR #{number}
        </div>
        <h1>{title || 'Pull request report'}</h1>
      </div>
      <div className="review-actions">
        {onAsk && (
          <button type="button" className="review-action" onClick={onAsk}>Ask about this change</button>
        )}
        <button type="button" className="review-action" ref={mapToggle} onClick={onToggle}>
          {reviewing ? <MapIcon size={15} aria-hidden="true" /> : <ArrowLeft size={15} aria-hidden="true" />}
          {reviewing ? 'Explore map' : 'Back to report'}
        </button>
      </div>
    </div>
  );
}
