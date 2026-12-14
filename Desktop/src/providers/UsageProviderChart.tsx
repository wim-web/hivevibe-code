// Adapted from T3 Code v0.1.16, apps/web/src/components/usage/UsageProviderChart.tsx (MIT).
import { useState } from "react";
import { t } from "../i18n";
import { agentFamily, providerName } from "./model";
import type { UsageRecord } from "./contract";

export function usageColor(provider: string) {
  switch (agentFamily(provider)) {
    case "codex": return "var(--contrast-foreground)";
    case "claude": return "#d97757";
    case "opencode": return "#5b9bbd";
    default: return provider.startsWith("pi") ? "#4d9f8a" : "var(--primary)";
  }
}

export function usagePeriod(timestamp: number, days: number) {
  const date = new Date(timestamp);
  if (days !== 1) return date.setHours(0, 0, 0, 0);
  return timestamp - (date.getMinutes() * 60000 + date.getSeconds() * 1000 + date.getMilliseconds());
}

function periodDates(days: number, now: number) {
  const last = usagePeriod(now, days);
  // A rolling day includes the partial hours on both ends.
  if (days === 1) return Array.from({ length: 25 }, (_, index) => last - (24 - index) * 3_600_000);
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(last);
    return date.setDate(date.getDate() - days + 1 + index);
  });
}

export function UsageProviderChart({ records, days, metric, format }: {
  records: UsageRecord[]; days: number; metric: "cost" | "tokens";
  format: (value: number | undefined) => string;
}) {
  const [hover, setHover] = useState<number>();
  const times = periodDates(days, Date.now());
  const series = new Map<string, Map<number, number>>();
  for (const record of records) {
    const amount = record[metric];
    if (amount == null) continue;
    const key = record.provider ?? "";
    const values = series.get(key) ?? new Map<number, number>();
    const bucket = usagePeriod(record.timestamp, days);
    values.set(bucket, (values.get(bucket) ?? 0) + amount);
    series.set(key, values);
  }
  const periods = times.map(timestamp => new Date(timestamp).toLocaleString(undefined,
    days === 1 ? { hour: "numeric" } : { month: "short", day: "numeric" }));
  const bands = [...series].map(([provider, readings]) => {
    const values = times.map(bucket => readings.get(bucket) ?? 0);
    return { provider, values, total: values.reduce((sum, amount) => sum + amount, 0),
      label: provider ? providerName(provider) : t("Unknown provider", "不明なプロバイダー"), color: usageColor(provider) };
  }).sort((a, b) => b.total - a.total);
  const peak = bands.reduce((max, item) => Math.max(max, ...item.values), 0);
  const scale = niceScale(peak, TICK_COUNT, metric === "tokens" ? 1 : 0.01);
  const stepX = VIEW_WIDTH / (times.length - 1);
  const paths = bands.map(band => {
    const line = curvePath(smoothCurve(band.values.map((amount, index) => ({
      x: index * stepX, y: valueToY(amount, scale.max),
    }))));
    return { ...band, line, area: areaPath(line) };
  });

  if (!paths.length) return <p className="py-8 text-sm text-muted-foreground">
    {metric === "cost" ? t("Unknown cost", "費用不明") : t("Unknown tokens", "トークン数不明")}
  </p>;
  return <div className="flex flex-col gap-1">
    <div className="flex gap-2">
      <div aria-hidden className="relative h-56 w-14 shrink-0">
        {scale.ticks.map(tick => <span key={tick} className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
          style={{ top: valueToY(tick, scale.max) / VIEW_HEIGHT * 100 + "%" }}>
          {tick === 0 ? "0" : metric === "tokens" ? tick.toLocaleString() : format(tick)}
        </span>)}
      </div>
      <div className="relative h-56 min-w-0 flex-1"
        onPointerMove={event => {
          const box = event.currentTarget.getBoundingClientRect();
          if (box.width > 0) setHover(Math.max(0, Math.min(periods.length - 1,
            Math.round((event.clientX - box.left) / box.width * (periods.length - 1)))));
        }} onPointerLeave={() => setHover(undefined)}>
        <svg className="h-full w-full" viewBox={"0 0 " + VIEW_WIDTH + " " + VIEW_HEIGHT} preserveAspectRatio="none" aria-hidden>
          {scale.ticks.map(tick => {
            const y = valueToY(tick, scale.max);
            return <line key={tick} x1={0} x2={VIEW_WIDTH} y1={y} y2={y} stroke="currentColor"
              strokeWidth={1} className="text-border" vectorEffect="non-scaling-stroke" />;
          })}
          {paths.map(({ provider, area, color }) => <path key={provider} d={area} fill={color} fillOpacity={0.12} />)}
          {paths.map(({ provider, line, color }) => <path key={provider} d={line} fill="none" stroke={color}
            strokeWidth={2} vectorEffect="non-scaling-stroke" />)}
          {hover != null && <line x1={hover * stepX} x2={hover * stepX} y1={0} y2={VIEW_HEIGHT} stroke="currentColor"
            strokeWidth={1} className="text-muted-foreground" vectorEffect="non-scaling-stroke" />}
        </svg>
        {hover != null && periods[hover] && <div className="pointer-events-none absolute top-1 z-10 flex max-w-full flex-col gap-1 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
          style={{ [hover >= times.length / 2 ? "right" : "left"]: Math.min(hover, times.length - 1 - hover) / (times.length - 1) * 100 + 2 + "%" }}>
          <span className="text-muted-foreground">{periods[hover]}</span>
          {paths.map(item => <div key={item.provider} className="flex min-w-0 items-center gap-2">
            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
            <span className="truncate">{item.label}</span>
            <span className="ms-auto tabular-nums">{format(item.values[hover])}</span>
          </div>)}
        </div>}
      </div>
    </div>
    <div aria-hidden className="flex justify-between pl-16 text-3xs text-muted-foreground uppercase">
      <span>{periods[0]}</span><span>{periods[Math.floor(periods.length / 2)]}</span><span>{periods.at(-1)}</span>
    </div>
    <div className="sr-only"><table>
      <caption>{days === 1 ? t("By hour", "時間別") : t("By day", "日別")}</caption>
      <thead><tr><th>{t("Period", "期間")}</th>{paths.map(item => <th key={item.provider}>{item.label}</th>)}</tr></thead>
      <tbody>{periods.map((period, index) => <tr key={times[index]}><th>{period}</th>
        {paths.map(item => <td key={item.provider}>{format(item.values[index])}</td>)}</tr>)}</tbody>
    </table></div>
  </div>;
}

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;
interface Point {
  readonly x: number;
  readonly y: number;
}

function monotoneTangents(points: readonly Point[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }

  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }

  return tangents;
}

interface CurveSegment {
  readonly from: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly to: Point;
}

function smoothCurve(points: readonly Point[]): readonly CurveSegment[] {
  if (points.length < 2) return [];
  const tangents = monotoneTangents(points);
  const segments: CurveSegment[] = [];

  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    segments.push({
      from,
      c1: { x: from.x + dx / 3, y: from.y + ((tangents[index] ?? 0) * dx) / 3 },
      c2: { x: to.x - dx / 3, y: to.y - ((tangents[index + 1] ?? 0) * dx) / 3 },
      to,
    });
  }
  return segments;
}

function curvePath(segments: readonly CurveSegment[]): string {
  const first = segments[0];
  if (first === undefined) return "";
  let path = `M${first.from.x.toFixed(2)},${first.from.y.toFixed(2)}`;
  for (const segment of segments) {
    path += ` C${segment.c1.x.toFixed(2)},${segment.c1.y.toFixed(2)} ${segment.c2.x.toFixed(2)},${segment.c2.y.toFixed(2)} ${segment.to.x.toFixed(2)},${segment.to.y.toFixed(2)}`;
  }
  return path;
}

function areaPath(line: string) {
  return line === "" ? "" : `${line} L${VIEW_WIDTH},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z`;
}

function niceScale(
  peak: number,
  count: number,
  minStep: number,
): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };

  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = Math.max(
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude,
    minStep,
  );

  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

function valueToY(value: number, max: number) {
  return max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);
}
