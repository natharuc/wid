import { useState, type ReactNode } from 'react';

interface ReportColumn<Row> {
  label: string;
  cell: (row: Row) => ReactNode;
}

export function NetworkReportTable<Row>({
  title,
  columns,
  rows,
  rowKey,
  emptyMessage,
}: {
  title: string;
  columns: readonly ReportColumn<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  emptyMessage: string;
}) {
  const [page, setPage] = useState(0);
  const pageSize = 10;
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const visiblePage = Math.min(lastPage, page);
  const offset = visiblePage * pageSize;
  return (
    <section className="card bg-base-100 border border-base-300 min-w-0">
      <div className="card-body p-4 sm:p-6 gap-3">
        <h3 className="card-title text-base">{title}</h3>
        {rows.length === 0 ? (
          <p className="text-sm text-base-content/70">{emptyMessage}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <caption className="sr-only">{title}</caption>
              <thead>
                <tr>
                  {columns.map(({ label }) => (
                    <th key={label} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(offset, offset + pageSize).map((row) => (
                  <tr key={rowKey(row)}>
                    {columns.map(({ label, cell }) => (
                      <td key={label}>{cell(row)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {lastPage > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <p aria-live="polite">
              {offset + 1}–{Math.min(offset + pageSize, rows.length)} of {rows.length}
            </p>
            <div className="join">
              <button
                type="button"
                className="btn btn-outline btn-xs join-item"
                aria-label={`Previous ${title.toLowerCase()} page`}
                disabled={visiblePage === 0}
                onClick={() => setPage(visiblePage - 1)}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn btn-outline btn-xs join-item"
                aria-label={`Next ${title.toLowerCase()} page`}
                disabled={visiblePage === lastPage}
                onClick={() => setPage(visiblePage + 1)}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

export type ReportDays = 1 | 7 | 30;

export function NetworkReportWindow({
  value,
  onChange,
}: {
  value: ReportDays;
  onChange: (days: ReportDays) => void;
}) {
  return (
    <label className="fieldset">
      <span className="fieldset-legend">Report window</span>
      <select
        className="select w-auto"
        value={value}
        onChange={(event) => onChange(Number(event.target.value) as ReportDays)}
      >
        <option value={1}>1 day</option>
        <option value={7}>7 days</option>
        <option value={30}>30 days</option>
      </select>
    </label>
  );
}
