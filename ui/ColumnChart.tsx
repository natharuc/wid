import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useNavigate } from './router';

export interface Series {
  id: string;
  label: string;
  fill: string;
  swatch: string;
}
export interface Column {
  key: string;
  tick: string;
  title: string;
  values: Partial<Record<string, number>>;
  note?: string;
  href?: string;
}

const axisWidth = 46;
const axisHeight = 24;
const topSpace = 10;
const gap = 2;
const widestBar = 24;
const tooltipWidth = 232;

// Clean steps of 1, 2 or 5, and never a fraction of a task or a prompt.
export function axisTicks(largest: number, wanted = 4) {
  const rough = Math.max(1, largest) / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].find((factor) => factor * power >= rough)! * power);
  const steps = Math.max(1, Math.ceil(largest / step));
  return Array.from({ length: steps + 1 }, (_, index) => index * step);
}

function useWidth() {
  const element = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const target = element.current!;
    const measure = () => setWidth(Math.floor(target.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  return [element, width] as const;
}

// Square on the baseline and rounded where the value ends.
function barPath(x: number, y: number, width: number, height: number, rounded: boolean) {
  const radius = rounded ? Math.min(4, width / 2, height) : 0;
  return `M${x} ${y + height}V${y + radius}Q${x} ${y} ${x + radius} ${y}H${x + width - radius}Q${x + width} ${y} ${x + width} ${y + radius}V${y + height}Z`;
}

export function ColumnChart({
  label,
  columns,
  series,
  format,
  formatTick = format,
  height = 200,
  unit = 'Day',
}: {
  label: string;
  columns: Column[];
  series: Series[];
  format: (value: number) => string;
  formatTick?: (value: number) => string;
  height?: number;
  // What one column is, for the table.
  unit?: string;
}) {
  const [element, width] = useWidth();
  const [active, setActive] = useState<number>();
  const navigate = useNavigate();
  const shown = series.filter(({ id }) => columns.some((column) => column.values[id]));
  const totals = columns.map(({ values }) =>
    series.reduce((sum, { id }) => sum + (values[id] ?? 0), 0),
  );
  const ticks = axisTicks(Math.max(0, ...totals));
  const plot = { width: Math.max(0, width - axisWidth), height: height - axisHeight - topSpace };
  const slot = plot.width / Math.max(1, columns.length);
  const bar = Math.max(2, Math.min(widestBar, slot - gap * 2));
  const yOf = (value: number) => topSpace + plot.height * (1 - value / ticks.at(-1)!);
  const labelEvery = Math.max(1, Math.ceil(46 / Math.max(1, slot)));
  const open = (event: MouseEvent, href: string) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  };
  const current = active === undefined ? undefined : columns[active];
  const center = axisWidth + slot * ((active ?? 0) + 0.5);
  const tooltipX =
    center + slot / 2 + 6 + tooltipWidth <= width
      ? center + slot / 2 + 6
      : Math.max(0, center - slot / 2 - 6 - tooltipWidth);

  return (
    <div className="space-y-3">
      {shown.length > 1 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-base-content/80">
          {shown.map(({ id, label: name, swatch }) => (
            <li key={id} className="flex items-center gap-1.5">
              <span className={`size-2.5 rounded-xs ${swatch}`} aria-hidden="true" />
              {name}
            </li>
          ))}
        </ul>
      )}
      <div ref={element} className="w-full">
        {width > 0 && (
          <svg
            width={width}
            height={height}
            role="group"
            aria-label={label}
            className="block overflow-visible"
            onPointerLeave={() => setActive(undefined)}
          >
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  x1={axisWidth}
                  x2={width}
                  y1={Math.round(yOf(tick)) + 0.5}
                  y2={Math.round(yOf(tick)) + 0.5}
                  className="stroke-base-content/15"
                />
                <text
                  x={axisWidth - 8}
                  y={yOf(tick)}
                  dy="0.32em"
                  textAnchor="end"
                  className="fill-base-content/70 text-[11px] tabular-nums"
                >
                  {formatTick(tick)}
                </text>
              </g>
            ))}
            {columns.map((column, index) => {
              const x = axisWidth + slot * index;
              const parts = shown.filter(({ id }) => column.values[id]);
              let base = 0;
              const summary = `${column.title}: ${
                parts.length
                  ? parts
                      .map(({ id, label: name }) => `${name} ${format(column.values[id]!)}`)
                      .join(', ')
                  : 'nothing recorded'
              }${column.note ? `. ${column.note}` : ''}`;
              const content = (
                <>
                  <rect
                    x={x}
                    y={topSpace}
                    width={slot}
                    height={plot.height}
                    className={active === index ? 'fill-base-content/8' : 'fill-transparent'}
                  />
                  {parts.map(({ id, fill }, position) => {
                    const from = yOf(base);
                    base += column.values[id]!;
                    const to = yOf(base);
                    const last = position === parts.length - 1;
                    const size = Math.max(1, from - to - (last ? 0 : gap));
                    return (
                      <path
                        key={id}
                        className={fill}
                        d={barPath(x + (slot - bar) / 2, from - size, bar, size, last)}
                      />
                    );
                  })}
                  {index % labelEvery === 0 && (
                    <text
                      x={x + slot / 2}
                      y={height - 6}
                      textAnchor="middle"
                      className="fill-base-content/70 text-[11px] tabular-nums"
                    >
                      {column.tick}
                    </text>
                  )}
                </>
              );
              const events = {
                'aria-label': summary,
                className: 'outline-none',
                onPointerEnter: () => setActive(index),
                onFocus: () => setActive(index),
                onBlur: () => setActive(undefined),
              };
              return column.href ? (
                <a
                  key={column.key}
                  href={column.href}
                  onClick={(event) => open(event, column.href!)}
                  {...events}
                >
                  {content}
                </a>
              ) : (
                <g key={column.key} role="img" tabIndex={0} {...events}>
                  {content}
                </g>
              );
            })}
            {current && (
              <foreignObject
                x={tooltipX}
                y={0}
                width={tooltipWidth}
                height={height}
                className="pointer-events-none overflow-visible"
              >
                <div className="space-y-1.5 rounded-box border border-base-content/15 bg-base-100 p-3 text-xs shadow-lg">
                  <p className="text-base-content/70">{current.title}</p>
                  {shown
                    .filter(({ id }) => current.values[id])
                    .map(({ id, label: name, swatch }) => (
                      <p key={id} className="flex items-center gap-2">
                        <span className={`h-0.5 w-3 shrink-0 ${swatch}`} />
                        <strong className="tabular-nums">{format(current.values[id]!)}</strong>
                        <span className="truncate text-base-content/70">{name}</span>
                      </p>
                    ))}
                  {!totals[active!] && <p>Nothing recorded</p>}
                  {current.note && <p className="text-base-content/70">{current.note}</p>}
                </div>
              </foreignObject>
            )}
          </svg>
        )}
      </div>
      <details className="text-xs">
        <summary className="w-fit cursor-pointer py-1 text-base-content/70">Show as table</summary>
        <div className="mt-2 max-h-72 overflow-auto">
          <table className="table table-xs">
            <thead>
              <tr>
                <th>{unit}</th>
                {shown.map(({ id, label: name }) => (
                  <th key={id} className="text-right">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {columns.map((column) => (
                <tr key={column.key}>
                  <td>{column.title}</td>
                  {shown.map(({ id }) => (
                    <td key={id} className="text-right tabular-nums">
                      {format(column.values[id] ?? 0)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
