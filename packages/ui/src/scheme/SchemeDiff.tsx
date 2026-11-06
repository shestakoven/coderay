import type { FileDiff, ReviewFileView } from '@ide/protocol';
import { DiffView } from '../history/DiffView';
import { Path } from './scheme-shared';
import { counts } from './review-scheme-model';
import { Numbers } from './SchemePart';

export interface SchemeDiffProps {
  file: ReviewFileView;
  /** The diff once the core sent it. */
  diff: FileDiff | null;
  /** What went wrong reading it; null while it is read or once it is there. */
  error: string | null;
  onBack: () => void;
  onRetry: () => void;
}

const BackIcon = () => (
  <svg className="bico" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
);

const GHOST_LINES = [72, 54, 86, 40, 66, 58];

/** One file's diff in place of the scheme: Back, the file and its counts over the diff. */
export function SchemeDiff({ file, diff, error, onBack, onRetry }: SchemeDiffProps) {
  return (
    <section className="sdiff" aria-label={`Diff of ${file.path}`}>
      <div className="sdiff-head">
        <button type="button" className="sghost sdiff-back" title="Back to the scheme (Esc)" autoFocus onClick={onBack}>
          <BackIcon />
          Back
        </button>
        <span className="sdiff-path" title={file.path}><Path path={file.path} /></span>
        <span className="sdiff-counts"><Numbers text={counts(file)} /></span>
      </div>
      <div className="sdiff-body">
        {error !== null ? (
          <div className="scheme-error">
            <p className="scheme-error-line" role="alert">{error}</p>
            <button type="button" className="bsess-secondary" onClick={onRetry}>Try again</button>
          </div>
        ) : diff === null ? (
          <div className="scheme-wait" aria-busy="true">
            <p className="scheme-wait-line">Reading the diff</p>
            <div className="sdiff-ghosts" aria-hidden="true">
              {GHOST_LINES.map((width, index) => <span key={index} className="sdiff-ghost" style={{ width: `${width}%` }} />)}
            </div>
          </div>
        ) : diff.binary ? (
          <p className="sdiff-note">A binary file: there are no lines to show.</p>
        ) : (
          <DiffView diff={diff} path={file.path} kind={file.op === '+' ? 'new' : file.op === '-' ? 'deleted' : 'modified'} />
        )}
      </div>
    </section>
  );
}
