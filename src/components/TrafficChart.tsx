import { useState } from 'react';
import type { TrafficBucket } from '../gateway/types';

interface TrafficChartProps {
  buckets: TrafficBucket[];
}

export function TrafficChart({ buckets }: TrafficChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (buckets.length === 0) {
    return (
      <div className="flex h-52 items-center justify-center text-sm text-slate-500 dark:text-slate-400">
        No traffic recorded yet. Send a request to{' '}
        <code className="mx-1 font-mono">/v1/chat/completions</code> to populate metrics.
      </div>
    );
  }

  const width = 760;
  const height = 210;
  const padLeft = 42;
  const padRight = 46;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxReq = Math.max(100, ...buckets.map((b) => b.requests));
  const maxLat = Math.max(500, ...buckets.map((b) => b.avgLatencyMs));
  const stepX = plotW / buckets.length;
  const barW = Math.min(28, Math.max(10, stepX * 0.48));

  const latencyPath = buckets
    .map((b, i) => {
      const cx = padLeft + i * stepX + stepX / 2;
      const cy = padTop + plotH - (b.avgLatencyMs / maxLat) * plotH;
      return `${i === 0 ? 'M' : 'L'} ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    })
    .join(' ');

  const activeBucket = hoveredIdx !== null ? buckets[hoveredIdx] : buckets[buckets.length - 1];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="h-2.5 w-2.5 shrink-0 rounded-xs bg-blue-600" />
            Requests
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="h-2.5 w-2.5 shrink-0 rounded-xs bg-amber-500" />
            Auto-Fallbacks
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="h-0.5 w-3.5 shrink-0 bg-slate-700 dark:bg-slate-200" />
            Avg Latency (ms)
          </span>
        </div>

        <div className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
          {activeBucket.label} · {activeBucket.requests.toLocaleString()} req ·{' '}
          {activeBucket.fallbacks} fallbacks · {activeBucket.avgLatencyMs}ms avg
        </div>
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-52 w-full min-w-[520px] select-none"
          role="img"
          aria-label="24-hour gateway request volume, fallback count, and average latency"
        >
          {/* Horizontal grid lines */}
          {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
            const y = padTop + plotH - ratio * plotH;
            const reqTick = Math.round(maxReq * ratio);
            const latTick = Math.round(maxLat * ratio);
            return (
              <g key={ratio}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  className="stroke-slate-200 dark:stroke-slate-800"
                  strokeWidth="1"
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  className="fill-slate-400 font-mono text-[10px] tabular-nums"
                >
                  {reqTick}
                </text>
                <text
                  x={width - padRight + 8}
                  y={y + 4}
                  textAnchor="start"
                  className="fill-slate-400 font-mono text-[10px] tabular-nums"
                >
                  {latTick}ms
                </text>
              </g>
            );
          })}

          {/* Bars for requests & fallbacks */}
          {buckets.map((b, i) => {
            const cx = padLeft + i * stepX + stepX / 2;
            const reqH = Math.max(2, (b.requests / maxReq) * plotH);
            const fbH = b.fallbacks > 0 ? Math.max(3, (b.fallbacks / maxReq) * plotH) : 0;
            const isHovered = hoveredIdx === i;

            return (
              <g
                key={b.label}
                onMouseEnter={() => setHoveredIdx(i)}
                onMouseLeave={() => setHoveredIdx(null)}
                className="cursor-pointer"
              >
                {isHovered && (
                  <rect
                    x={padLeft + i * stepX + 2}
                    y={padTop}
                    width={stepX - 4}
                    height={plotH}
                    className="fill-slate-100 dark:fill-slate-800/60"
                    rx="4"
                  />
                )}
                <rect
                  x={cx - barW / 2}
                  y={padTop + plotH - reqH}
                  width={barW}
                  height={reqH}
                  rx="2"
                  className={
                    isHovered
                      ? 'fill-blue-600'
                      : 'fill-blue-600/80 dark:fill-blue-500/80'
                  }
                />
                {fbH > 0 && (
                  <rect
                    x={cx - barW / 2}
                    y={padTop + plotH - fbH}
                    width={barW}
                    height={fbH}
                    rx="2"
                    className="fill-amber-500"
                  />
                )}
                <text
                  x={cx}
                  y={height - 8}
                  textAnchor="middle"
                  className="fill-slate-500 font-mono text-[10px] dark:fill-slate-400"
                >
                  {b.label}
                </text>
              </g>
            );
          })}

          {/* Latency trend line */}
          <path
            d={latencyPath}
            fill="none"
            className="stroke-slate-700 dark:stroke-slate-200"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {buckets.map((b, i) => {
            const cx = padLeft + i * stepX + stepX / 2;
            const cy = padTop + plotH - (b.avgLatencyMs / maxLat) * plotH;
            return (
              <circle
                key={`pt-${b.label}`}
                cx={cx}
                cy={cy}
                r={hoveredIdx === i ? 4 : 2.5}
                className="fill-white stroke-slate-800 dark:fill-slate-900 dark:stroke-slate-100"
                strokeWidth="1.75"
              />
            );
          })}
        </svg>
      </div>
    </div>
  );
}
