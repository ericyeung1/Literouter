import { useState } from 'react';
import type { TrafficBucket } from '../gateway/types';

interface TrafficChartProps {
  buckets: TrafficBucket[];
}

export function TrafficChart({ buckets }: TrafficChartProps) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (buckets.length === 0) {
    return (
      <div className="flex h-52 items-center justify-center text-sm text-[var(--eco-muted)]">
        No traffic recorded yet. Send a request to{' '}
        <code className="mx-1 font-mono text-[var(--eco-text)]">/v1/chat/completions</code> to
        populate metrics.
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

  const activeIdx =
    hoveredIdx !== null
      ? hoveredIdx
      : selectedIdx !== null && selectedIdx < buckets.length
        ? selectedIdx
        : buckets.length - 1;
  const activeBucket = buckets[activeIdx] ?? buckets[buckets.length - 1];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--eco-muted)]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="h-2.5 w-2.5 shrink-0 rounded-xs bg-[#2962ff]" />
            Requests
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="h-2.5 w-2.5 shrink-0 rounded-xs bg-amber-500" />
            Auto-Fallbacks
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="h-0.5 w-3.5 shrink-0 bg-[#26a69a]" />
            Avg Latency (ms)
          </span>
        </div>

        <div
          data-testid="traffic-chart-readout"
          aria-live="polite"
          className="font-mono text-xs tabular-nums text-[var(--eco-text)]"
        >
          {activeBucket.label} · {activeBucket.requests.toLocaleString()} req ·{' '}
          {activeBucket.fallbacks} fallbacks · {activeBucket.avgLatencyMs}ms avg
        </div>
      </div>

      <div className="w-full">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-48 w-full select-none sm:h-52"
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
                  stroke="var(--eco-border)"
                  strokeWidth="1"
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="var(--eco-muted)"
                  className="font-mono text-[10px] tabular-nums"
                >
                  {reqTick}
                </text>
                <text
                  x={width - padRight + 8}
                  y={y + 4}
                  textAnchor="start"
                  fill="var(--eco-muted)"
                  className="font-mono text-[10px] tabular-nums"
                >
                  {latTick}ms
                </text>
              </g>
            );
          })}

          {/* Interactive bars (tap, click, keyboard & hover) */}
          {buckets.map((b, i) => {
            const cx = padLeft + i * stepX + stepX / 2;
            const reqH = Math.max(2, (b.requests / maxReq) * plotH);
            const fbH = b.fallbacks > 0 ? Math.max(3, (b.fallbacks / maxReq) * plotH) : 0;
            const isActive = activeIdx === i;

            return (
              <g
                key={b.label}
                role="button"
                tabIndex={0}
                aria-label={`Inspect traffic bucket ${b.label}: ${b.requests} requests, ${b.fallbacks} fallbacks, ${b.avgLatencyMs}ms avg latency`}
                aria-pressed={selectedIdx === i}
                onMouseEnter={() => setHoveredIdx(i)}
                onMouseLeave={() => setHoveredIdx(null)}
                onClick={() => setSelectedIdx((prev) => (prev === i ? null : i))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedIdx((prev) => (prev === i ? null : i));
                  }
                }}
                className="cursor-pointer focus:outline-none"
              >
                <rect
                  x={padLeft + i * stepX + 1}
                  y={padTop}
                  width={Math.max(12, stepX - 2)}
                  height={plotH}
                  fill={isActive ? 'var(--eco-accent)' : 'transparent'}
                  fillOpacity={isActive ? 0.14 : 0}
                  rx="4"
                />
                <rect
                  x={cx - barW / 2}
                  y={padTop + plotH - reqH}
                  width={barW}
                  height={reqH}
                  rx="2"
                  fill="#2962ff"
                  fillOpacity={isActive ? 1 : 0.72}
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
                  fill={isActive ? 'var(--eco-text)' : 'var(--eco-muted)'}
                  className="font-mono text-[10px]"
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
            stroke="#26a69a"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
            className="pointer-events-none"
          />

          {buckets.map((b, i) => {
            const cx = padLeft + i * stepX + stepX / 2;
            const cy = padTop + plotH - (b.avgLatencyMs / maxLat) * plotH;
            return (
              <circle
                key={`pt-${b.label}`}
                cx={cx}
                cy={cy}
                r={activeIdx === i ? 4.5 : 2.5}
                fill="var(--eco-surface)"
                stroke="#26a69a"
                strokeWidth="1.75"
                className="pointer-events-none"
              />
            );
          })}
        </svg>
      </div>

      {/* Touch-friendly bucket selector strip on small screens */}
      <div
        className="mt-2 flex items-center gap-1 overflow-x-auto pb-1 sm:hidden"
        role="group"
        aria-label="Select traffic time bucket"
      >
        {buckets.map((b, i) => {
          const isSelected = activeIdx === i;
          return (
            <button
              key={`btn-${b.label}`}
              type="button"
              onClick={() => setSelectedIdx(i)}
              aria-pressed={isSelected}
              className={`min-h-[36px] shrink-0 rounded border px-2 font-mono text-[11px] tabular-nums transition-colors ${
                isSelected
                  ? 'border-[var(--eco-accent)] bg-[var(--eco-accent)]/20 text-[var(--eco-text)]'
                  : 'border-[var(--eco-border)] bg-[var(--eco-bg)] text-[var(--eco-muted)]'
              }`}
            >
              {b.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
