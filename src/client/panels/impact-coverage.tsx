import type { ImpactReport } from '../api.ts';
import type { describeImpactCoverage } from '../impact-coverage.ts';
import { plural } from '../format.ts';

type Coverage = ReturnType<typeof describeImpactCoverage>;

export function ImpactCoverage({ report, coverage, onOpenChangedFiles, onViewEvidence }: {
  report: ImpactReport;
  coverage: Coverage;
  onOpenChangedFiles: () => void;
  onViewEvidence?: () => void;
}) {
  const { affected, counts, limits } = coverage;
  // Keep individual paths inside the disclosure, not on the first line of the report.
  const lead = limits[0]?.detail.split('. First: ')[0];
  return (
    <div className="impact-summary impact-report-summary" role="region" aria-label="Impact summary">
      <section className="impact-report-row" data-report-row="changed">
        <h3>Changed</h3>
        <div className="impact-report-value">
          {report.summary.changedFiles ? <>
            {plural(report.summary.changedFiles, 'file')} in the patch.{' '}
            <button type="button" className="impact-report-link" onClick={onOpenChangedFiles}>View changed files</button>
          </> : 'No files changed between these revisions.'}
        </div>
      </section>
      <section className="impact-report-row" data-report-row="affected">
        <h3>May be affected</h3>
        <div className="impact-report-value">
          {affected ?? <dl className="impact-counts">
            <div><dt>Direct symbols (1 hop)</dt><dd data-count="direct-symbols">{counts.directSymbols}</dd></div>
            <div><dt>Indirect symbols (2+ hops)</dt><dd data-count="indirect-symbols">{counts.indirectSymbols}</dd></div>
            <div><dt>Files with file-level references</dt><dd data-count="file-references">{counts.fileReferenceFiles}</dd></div>
          </dl>}
          {onViewEvidence && <button type="button" className="impact-report-link" onClick={onViewEvidence}>View evidence paths</button>}
        </div>
      </section>
      <section className="impact-report-row" data-report-row="unassessed">
        <h3>Not assessed</h3>
        <div className="impact-report-value">
          {lead ?? 'No additional limits reported for this search.'}
          {limits.length > 0 && <details className="impact-report-limits">
            <summary>View coverage details</summary>
            <ul aria-label="Coverage limits">
              {limits.map(({ detail, paths }) => <li key={detail}>
                {detail}
                {paths.length > 0 && !detail.includes('. First: ') && <div className="impact-note">
                  {paths.slice(0, 5).map((path, index) => <span key={path}>{index > 0 && ', '}<code>{path}</code></span>)}
                  {paths.length > 5 && ' …'}
                </div>}
              </li>)}
            </ul>
          </details>}
        </div>
      </section>
      <p className="impact-runtime-note">Runtime behavior not tested.</p>
    </div>
  );
}
