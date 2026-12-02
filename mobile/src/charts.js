import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, View } from 'react-native';
import { nativeFamily } from './fonts';
import { Text as RNText } from './text';
import Svg, { Circle, G, Line, Path, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import { CHART_COLORS, COLORS, compact, styles } from './theme';

/** Work Sans for chart labels on iOS / Android (the web gets it from CSS). */
function svgFont(weight = 400) {
  const family = nativeFamily(weight);
  return family ? { fontFamily: family } : {};
}

function niceMax(value) {
  if (!value || value <= 0) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return step * magnitude;
}

export function EmptyChart({ label = 'No data for this period.' }) {
  return <RNText style={styles.empty}>{label}</RNText>;
}

/*
 * Charts draw at the width of their container instead of a fixed 340px, so on
 * a desktop they fill the card rather than sitting small in the middle, and
 * axis text stays the same size at every width. An explicit `width` still wins.
 */
const MAX_CHART_WIDTH = 1100;
function autoWidth(Chart) {
  return function Responsive(props) {
    const [measured, setMeasured] = useState(0);
    if (props.width) return <Chart {...props} />;
    return (
      <View
        style={{ width: '100%' }}
        onLayout={(e) => {
          const w = Math.round(Math.min(MAX_CHART_WIDTH, e.nativeEvent.layout.width));
          if (w && Math.abs(w - measured) > 2) setMeasured(w);
        }}
      >
        {measured > 0 && <Chart {...props} width={measured} />}
      </View>
    );
  };
}

/** Vertical bars with a value axis. `data` = [{ label, value }]. */
function BarChartBase({ data = [], height = 220, width = 340, color = COLORS.primary, format = compact, onBarPress, fullFormat }) {
  const [picked, setPicked] = useState(null);
  if (!data.length || data.every((d) => !Number(d.value))) return <EmptyChart />;

  const padLeft = 42;
  const padBottom = 34;
  const padTop = 22; // room for the value printed above the tallest bar
  const plotWidth = width - padLeft - 8;
  const plotHeight = height - padBottom - padTop;
  const max = niceMax(Math.max(...data.map((d) => Number(d.value) || 0)));
  const slot = plotWidth / data.length;
  const barWidth = Math.max(8, Math.min(44, slot * 0.6));
  const labelChars = Math.max(4, Math.floor(slot / 6.5));

  // 7.18: tap (or hover) a bar for its exact figure; a second tap opens it.
  const tip = picked != null && data[picked] ? data[picked] : null;
  return (
    <View style={{ width: '100%' }}>
    <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
      {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
        const y = padTop + plotHeight * (1 - tick);
        return (
          <G key={tick}>
            <Line x1={padLeft} y1={y} x2={width - 8} y2={y} stroke={COLORS.border} strokeWidth={1} />
            <SvgText {...svgFont()} x={padLeft - 6} y={y + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">
              {format(max * tick)}
            </SvgText>
          </G>
        );
      })}
      {data.map((item, index) => {
        const value = Number(item.value) || 0;
        const barHeight = Math.max(1, (value / max) * plotHeight);
        const x = padLeft + slot * index + (slot - barWidth) / 2;
        const y = padTop + plotHeight - barHeight;
        return (
          <G key={index}>
            <Rect x={x} y={y} width={barWidth} height={barHeight} rx={3} fill={item.color || color} />
            <SvgText {...svgFont()}
              x={x + barWidth / 2}
              y={height - padBottom + 15}
              fontSize="11"
              fill={COLORS.muted}
              textAnchor="middle"
            >
              {String(item.label).slice(0, labelChars)}
            </SvgText>
            {value > 0 && (
              <SvgText {...svgFont()} x={x + barWidth / 2} y={y - 5} fontSize="11" fill={COLORS.text} textAnchor="middle">
                {format(value)}
              </SvgText>
            )}
          </G>
        );
      })}
      {tip && (() => {
        const i = picked;
        const x = padLeft + slot * i + slot / 2;
        const text = `${String(tip.label)}: ${(fullFormat || format)(Number(tip.value) || 0)}`;
        const w = Math.min(width - 8, Math.max(80, text.length * 6.6 + 16));
        const left = Math.max(4, Math.min(width - w - 4, x - w / 2));
        return (
          <G>
            <Rect x={left} y={2} width={w} height={22} rx={6} fill={COLORS.text} opacity={0.92} />
            <SvgText {...svgFont(600)} x={left + w / 2} y={17} fontSize="12" fill={COLORS.surface} textAnchor="middle">{text}</SvgText>
          </G>
        );
      })()}
    </Svg>
    {data.map((item, index) => (
      <Pressable
        key={`hit-${index}`}
        accessibilityRole="button"
        accessibilityLabel={`${item.label}: ${format(Number(item.value) || 0)}`}
        onHoverIn={() => setPicked(index)}
        onHoverOut={() => setPicked((p) => (p === index ? null : p))}
        onPress={() => {
          if (picked === index && onBarPress) onBarPress(item, index);
          else setPicked(index);
        }}
        style={{ position: 'absolute', left: padLeft + slot * index, top: padTop, width: slot, height: plotHeight + padBottom }}
      />
    ))}
    </View>
  );
}

/** Horizontal bars, better for long labels such as crew names. */
function RankBarChartBase({ data = [], width = 340, rowHeight = 30, format = compact }) {
  if (!data.length) return <EmptyChart />;
  rowHeight = Math.max(rowHeight, 32);
  const height = data.length * rowHeight + 16;
  const labelWidth = Math.round(Math.min(200, Math.max(110, width * 0.28)));
  const labelChars = Math.floor(labelWidth / 7);
  const plotWidth = width - labelWidth - 64;
  const max = Math.max(...data.map((d) => Number(d.value) || 0)) || 1;

  return (
    <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
      {data.map((item, index) => {
        const value = Number(item.value) || 0;
        const barWidth = Math.max(2, (value / max) * plotWidth);
        const y = index * rowHeight + 8;
        return (
          <G key={index}>
            <SvgText {...svgFont()} x={0} y={y + 15} fontSize="12" fill={COLORS.text}>
              {String(item.label).slice(0, labelChars)}
            </SvgText>
            <Rect
              x={labelWidth} y={y + 3} width={plotWidth} height={rowHeight - 12}
              rx={4} fill={COLORS.surfaceAlt}
            />
            <Rect
              x={labelWidth} y={y + 3} width={barWidth} height={rowHeight - 12}
              rx={4} fill={item.color || CHART_COLORS[index % CHART_COLORS.length]}
            />
            <SvgText {...svgFont()} x={labelWidth + plotWidth + 8} y={y + 15} fontSize="12" fill={COLORS.muted}>
              {format(value)}
            </SvgText>
          </G>
        );
      })}
    </Svg>
  );
}

/** Line chart with a target reference line. `data` = [{ label, value }]. */
function LineChartBase({ data = [], height = 220, width = 340, target = null, format = compact, compare = null, labels = null, fullFormat }) {
  const [picked, setPicked] = useState(null);
  if (data.length < 2) return <EmptyChart label="At least two data points are needed for a trend." />;

  const padLeft = 42;
  const padBottom = 30;
  const padTop = 12;
  const plotWidth = width - padLeft - 10;
  const plotHeight = height - padBottom - padTop;
  const values = data.map((d) => Number(d.value) || 0);
  const earlier = (compare || []).slice(0, data.length).map((d) => Number(d.value) || 0);
  const max = niceMax(Math.max(...values, ...earlier, target || 0));
  const stepX = plotWidth / (data.length - 1);
  const pointFor = (value, index) => [
    padLeft + stepX * index,
    padTop + plotHeight - (value / max) * plotHeight,
  ];
  const points = values.map(pointFor).map((p) => p.join(',')).join(' ');

  return (
    <View style={{ width: '100%' }}>
    <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
      {[0, 0.5, 1].map((tick) => {
        const y = padTop + plotHeight * (1 - tick);
        return (
          <G key={tick}>
            <Line x1={padLeft} y1={y} x2={width - 10} y2={y} stroke={COLORS.border} strokeWidth={1} />
            <SvgText {...svgFont()} x={padLeft - 6} y={y + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">
              {format(max * tick)}
            </SvgText>
          </G>
        );
      })}
      {target ? (
        <G>
          <Line
            x1={padLeft}
            y1={padTop + plotHeight - (target / max) * plotHeight}
            x2={width - 10}
            y2={padTop + plotHeight - (target / max) * plotHeight}
            stroke={COLORS.accent}
            strokeWidth={1.5}
            strokeDasharray="5 4"
          />
          <SvgText {...svgFont()}
            x={width - 12}
            y={padTop + plotHeight - (target / max) * plotHeight - 5}
            fontSize="11"
            fill={COLORS.accent}
            textAnchor="end"
          >
            target
          </SvgText>
        </G>
      ) : null}
      {earlier.length > 1 && (
        <Polyline points={earlier.map(pointFor).map((p) => p.join(',')).join(' ')} fill="none" stroke={COLORS.accent} strokeWidth={2} strokeDasharray="6 4" opacity={0.85} />
      )}
      <Polyline points={points} fill="none" stroke={COLORS.primary} strokeWidth={2.5} />
      {picked != null && (() => {
        const [px] = pointFor(values[picked], picked);
        const lines = [`${data[picked].label}: ${(fullFormat || format)(values[picked])}`];
        if (earlier[picked] != null) lines.push(`${labels ? labels[1] : 'Before'}: ${(fullFormat || format)(earlier[picked])}`);
        const w = Math.min(width - 8, Math.max(...lines.map((l) => l.length)) * 6.6 + 16);
        const left = Math.max(4, Math.min(width - w - 4, px - w / 2));
        return (
          <G>
            <Line x1={px} y1={padTop} x2={px} y2={padTop + plotHeight} stroke={COLORS.muted} strokeWidth={1} strokeDasharray="3 3" />
            <Rect x={left} y={padTop} width={w} height={8 + lines.length * 16} rx={6} fill={COLORS.text} opacity={0.92} />
            {lines.map((l, i) => (
              <SvgText key={i} {...svgFont(600)} x={left + 8} y={padTop + 16 + i * 16} fontSize="12" fill={COLORS.surface}>{l}</SvgText>
            ))}
          </G>
        );
      })()}
      {values.map((value, index) => {
        const [x, y] = pointFor(value, index);
        return <Circle key={index} cx={x} cy={y} r={3.5} fill={COLORS.primary} />;
      })}
      {data.map((item, index) => {
        if (data.length > 8 && index % Math.ceil(data.length / 6) !== 0) return null;
        return (
          <SvgText {...svgFont()}
            key={index}
            x={padLeft + stepX * index}
            y={height - padBottom + 16}
            fontSize="11"
            fill={COLORS.muted}
            textAnchor="middle"
          >
            {String(item.label).slice(5)}
          </SvgText>
        );
      })}
    </Svg>
    {data.map((item, index) => (
      <Pressable
        key={`hit-${index}`}
        accessibilityRole="button"
        accessibilityLabel={`${item.label}: ${format(values[index])}`}
        onHoverIn={() => setPicked(index)}
        onPress={() => setPicked(picked === index ? null : index)}
        style={{ position: 'absolute', left: padLeft + stepX * index - stepX / 2, top: padTop, width: stepX, height: plotHeight }}
      />
    ))}
    {earlier.length > 1 && labels && (
      <View style={[styles.row, { gap: 16, justifyContent: 'center' }]}>
        {[[labels[0], COLORS.primary], [labels[1], COLORS.accent]].map(([l, c]) => (
          <View key={l} style={[styles.row, { gap: 6, alignItems: 'center' }]}>
            <View style={{ width: 16, height: 3, backgroundColor: c, borderRadius: 2 }} />
            <RNText style={{ fontSize: 12, color: COLORS.muted }}>{l}</RNText>
          </View>
        ))}
      </View>
    )}
    </View>
  );
}

function arcPath(cx, cy, radius, inner, start, end) {
  const toXY = (angle, r) => [
    cx + r * Math.cos((angle - 90) * (Math.PI / 180)),
    cy + r * Math.sin((angle - 90) * (Math.PI / 180)),
  ];
  const large = end - start > 180 ? 1 : 0;
  const [x1, y1] = toXY(start, radius);
  const [x2, y2] = toXY(end, radius);
  const [x3, y3] = toXY(end, inner);
  const [x4, y4] = toXY(start, inner);
  return `M ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} L ${x3} ${y3} A ${inner} ${inner} 0 ${large} 0 ${x4} ${y4} Z`;
}

/** Donut with a legend. `data` = [{ label, value }]. */
export function DonutChart({ data = [], size = 168, format = compact }) {
  const usable = data.filter((d) => Number(d.value) > 0);
  if (!usable.length) return <EmptyChart />;
  const total = usable.reduce((sum, d) => sum + Number(d.value), 0);
  const radius = size / 2 - 4;
  const inner = radius * 0.58;
  let angle = 0;

  return (
    <View style={[styles.row, { alignItems: 'center', gap: 14, flexWrap: 'wrap' }]}>
      <Svg width={size} height={size}>
        {usable.map((item, index) => {
          const sweep = (Number(item.value) / total) * 360;
          const path = arcPath(size / 2, size / 2, radius, inner, angle, angle + sweep - 0.4);
          angle += sweep;
          return <Path key={index} d={path} fill={CHART_COLORS[index % CHART_COLORS.length]} />;
        })}
        <SvgText {...svgFont(600)}
          x={size / 2} y={size / 2 + 5} fontSize="14" fontWeight="600"
          fill={COLORS.text} textAnchor="middle"
        >
          {format(total)}
        </SvgText>
      </Svg>
      <View style={{ flex: 1, minWidth: 130 }}>
        {usable.map((item, index) => (
          <View key={index} style={[styles.rowBetween, { paddingVertical: 3 }]}>
            <View style={[styles.row, { gap: 6, flex: 1 }]}>
              <View
                style={{
                  width: 10, height: 10, borderRadius: 3,
                  backgroundColor: CHART_COLORS[index % CHART_COLORS.length],
                }}
              />
              <RNText style={{ fontSize: 13, color: COLORS.text, flex: 1 }} numberOfLines={1}>
                {item.label}
              </RNText>
            </View>
            <RNText style={{ fontSize: 13, color: COLORS.muted, fontVariant: ['tabular-nums'] }}>
              {((Number(item.value) / total) * 100).toFixed(0)}%
            </RNText>
          </View>
        ))}
      </View>
    </View>
  );
}

/** Horizontal progress bar used for target achievement. */
export function ProgressBar({ value, max, tone = COLORS.primary, height = 10 }) {
  const ratio = Math.max(0, Math.min(1.5, (Number(value) || 0) / (Number(max) || 1)));
  return (
    <View style={{ backgroundColor: COLORS.surfaceAlt, borderRadius: height, height, overflow: 'hidden' }}>
      <View
        style={{
          width: `${Math.min(100, ratio * 100)}%`,
          height,
          backgroundColor: ratio >= 1 ? COLORS.success : ratio >= 0.7 ? tone : COLORS.warning,
        }}
      />
    </View>
  );
}

export const BarChart = growIn(autoWidth(BarChartBase));
export const RankBarChart = autoWidth(RankBarChartBase);
export const LineChartView = growIn(autoWidth(LineChartBase));


/* ------------------------------------------------------------------ */
/* 7.18: motion and comparison charts                                  */
/* ------------------------------------------------------------------ */

/** Fades and lifts a block into place; `index` staggers a list of blocks. */
export function Reveal({ children, index = 0, style }) {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(value, {
      toValue: 1, duration: 420, delay: Math.min(index, 8) * 60,
      easing: Easing.out(Easing.cubic), useNativeDriver: false,
    }).start();
  }, [value, index]);
  return (
    <Animated.View style={[style, {
      opacity: value,
      transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }) }],
    }]}
    >
      {children}
    </Animated.View>
  );
}

/** Charts rise from the baseline when they first appear. */
function growIn(Chart) {
  return function Grown(props) {
    const value = useRef(new Animated.Value(0)).current;
    useEffect(() => {
      Animated.timing(value, { toValue: 1, duration: 650, easing: Easing.out(Easing.back(1.2)), useNativeDriver: false }).start();
    }, [value]);
    return (
      <Animated.View style={{
        opacity: value.interpolate({ inputRange: [0, 0.3, 1], outputRange: [0, 1, 1] }),
        transform: [{ scaleY: value.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }) }],
        transformOrigin: 'bottom',
      }}
      >
        <Chart {...props} />
      </Animated.View>
    );
  };
}

export const COMPARE_COLORS = { a: '#0B4F8A', b: '#E4572E' };

/** One animated bar that grows to its share of the row. */
function GrowBar({ ratio, color, height = 12 }) {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(value, { toValue: Math.max(0, Math.min(1, ratio)), duration: 700, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start();
  }, [value, ratio]);
  return (
    <View style={{ height, backgroundColor: COLORS.surfaceAlt, borderRadius: height, overflow: 'hidden', flex: 1 }}>
      <Animated.View style={{
        height, borderRadius: height, backgroundColor: color,
        width: value.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }),
      }}
      />
    </View>
  );
}

/** A (blue) against B (orange), row by row: [{ label, a, b }]. */
export function CompareBars({ rows = [], format = compact, labels = ['A', 'B'], perRow = false }) {
  if (!rows.length) return <EmptyChart />;
  const overall = Math.max(1, ...rows.flatMap((r) => [Math.abs(Number(r.a) || 0), Math.abs(Number(r.b) || 0)]));
  return (
    <View>
      {rows.map((r, i) => {
        const a = Number(r.a) || 0;
        const b = Number(r.b) || 0;
        const change = b ? ((a - b) / Math.abs(b)) * 100 : (a ? 100 : 0);
        const max = perRow ? Math.max(1, Math.abs(a), Math.abs(b)) : overall;
        return (
          <View key={`${r.label}-${i}`} style={{ paddingVertical: 7, borderBottomWidth: i < rows.length - 1 ? 1 : 0, borderBottomColor: COLORS.border }}>
            <View style={[styles.rowBetween, { marginBottom: 4 }]}>
              <RNText style={{ fontSize: 13, fontWeight: '600', color: COLORS.text, flex: 1 }} numberOfLines={1}>{r.label}</RNText>
              <RNText style={{ fontSize: 12, fontWeight: '700', color: change > 0.05 ? COLORS.success : change < -0.05 ? COLORS.danger : COLORS.muted }}>
                {change > 0.05 ? '\u25B2' : change < -0.05 ? '\u25BC' : '\u25CF'} {Math.abs(change).toFixed(1)}%
              </RNText>
            </View>
            {[[labels[0], a, COMPARE_COLORS.a], [labels[1], b, COMPARE_COLORS.b]].map(([name, v, color]) => (
              <View key={name} style={[styles.row, { alignItems: 'center', gap: 8, marginTop: 2 }]}>
                <RNText style={{ width: 16, fontSize: 11, fontWeight: '700', color }}>{name}</RNText>
                <GrowBar ratio={Math.abs(v) / max} color={color} />
                <RNText numberOfLines={1} style={{ minWidth: 84, maxWidth: 140, fontSize: 12, textAlign: 'right', color: COLORS.text, fontVariant: ['tabular-nums'] }}>{(r.format || format)(v)}</RNText>
              </View>
            ))}
          </View>
        );
      })}
    </View>
  );
}

/** Two series on one chart, matched by position (day 1 with day 1). */
function DualLineChartBase({ a = [], b = [], height = 230, width = 340, format = compact, labels = ['A', 'B'] }) {
  const n = Math.max(a.length, b.length);
  if (n < 2) return <EmptyChart label="At least two days are needed for a trend line." />;
  const padLeft = 44; const padBottom = 30; const padTop = 14;
  const plotWidth = width - padLeft - 10; const plotHeight = height - padBottom - padTop;
  const max = niceMax(Math.max(1, ...a.map((d) => Number(d.value) || 0), ...b.map((d) => Number(d.value) || 0)));
  const stepX = plotWidth / (n - 1);
  const pts = (series) => series.map((d, i) => `${padLeft + stepX * i},${padTop + plotHeight - ((Number(d.value) || 0) / max) * plotHeight}`).join(' ');
  return (
    <View>
      <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        {[0, 0.5, 1].map((tick) => {
          const y = padTop + plotHeight * (1 - tick);
          return (
            <G key={tick}>
              <Line x1={padLeft} y1={y} x2={width - 10} y2={y} stroke={COLORS.border} strokeWidth={1} />
              <SvgText {...svgFont()} x={padLeft - 6} y={y + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">{format(max * tick)}</SvgText>
            </G>
          );
        })}
        {b.length > 1 && <Polyline points={pts(b)} fill="none" stroke={COMPARE_COLORS.b} strokeWidth={2.5} strokeDasharray="6 4" />}
        {a.length > 1 && <Polyline points={pts(a)} fill="none" stroke={COMPARE_COLORS.a} strokeWidth={2.8} />}
        {Array.from({ length: n }).map((_, i) => (n > 10 && i % Math.ceil(n / 8) !== 0 ? null : (
          <SvgText {...svgFont()} key={i} x={padLeft + stepX * i} y={height - padBottom + 16} fontSize="11" fill={COLORS.muted} textAnchor="middle">
            {i + 1}
          </SvgText>
        )))}
      </Svg>
      <View style={[styles.row, { gap: 16, justifyContent: 'center' }]}>
        {[[labels[0], COMPARE_COLORS.a], [labels[1], COMPARE_COLORS.b]].map(([l, c]) => (
          <View key={l} style={[styles.row, { gap: 6, alignItems: 'center' }]}>
            <View style={{ width: 16, height: 3, backgroundColor: c, borderRadius: 2 }} />
            <RNText style={{ fontSize: 12, color: COLORS.muted }} numberOfLines={1}>{l}</RNText>
          </View>
        ))}
      </View>
    </View>
  );
}
export const DualLineChart = growIn(autoWidth(DualLineChartBase));


/* ------------------------------------------------------------------ */
/* 7.19: comparison charts — grouped columns, change, share, lines     */
/* ------------------------------------------------------------------ */

/** A small legend: A (blue) and B (orange). */
export function CompareLegend({ labels = ['A', 'B'], dashedB = false }) {
  return (
    <View style={[styles.row, { gap: 16, justifyContent: 'center', flexWrap: 'wrap', marginTop: 6 }]}>
      {[[labels[0], COMPARE_COLORS.a, false], [labels[1], COMPARE_COLORS.b, dashedB]].map(([l, c, dashed]) => (
        <View key={l} style={[styles.row, { gap: 6, alignItems: 'center' }]}>
          {dashed
            ? <View style={{ width: 18, height: 0, borderTopWidth: 2.5, borderTopColor: c, borderStyle: 'dashed' }} />
            : <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: c }} />}
          <RNText style={{ fontSize: 12, color: COLORS.muted }} numberOfLines={1}>{l}</RNText>
        </View>
      ))}
    </View>
  );
}

/** Vertical columns, A beside B for each category: rows = [{ label, a, b }]. */
function GroupedColumnChartBase({ rows = [], height = 260, width = 340, format = compact, fullFormat, labels = ['A', 'B'] }) {
  const [picked, setPicked] = useState(null);
  if (!rows.length || rows.every((r) => !Number(r.a) && !Number(r.b))) return <EmptyChart />;
  const padLeft = 48; const padBottom = 42; const padTop = 26;
  const plotWidth = width - padLeft - 8;
  const plotHeight = height - padBottom - padTop;
  const max = niceMax(Math.max(...rows.flatMap((r) => [Number(r.a) || 0, Number(r.b) || 0])));
  const slot = plotWidth / rows.length;
  const bar = Math.max(5, Math.min(30, slot * 0.34));
  const gap = Math.min(4, bar * 0.2);
  const chars = Math.max(3, Math.floor(slot / 6.6));
  const fmt = fullFormat || format;
  return (
    <View style={{ width: '100%' }}>
      <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
          const y = padTop + plotHeight * (1 - tick);
          return (
            <G key={tick}>
              <Line x1={padLeft} y1={y} x2={width - 8} y2={y} stroke={COLORS.border} strokeWidth={1} strokeDasharray={tick ? '3 4' : undefined} />
              <SvgText {...svgFont()} x={padLeft - 6} y={y + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">{format(max * tick)}</SvgText>
            </G>
          );
        })}
        {rows.map((r, i) => {
          const cx = padLeft + slot * i + slot / 2;
          const active = picked === i;
          return (
            <G key={`${r.label}-${i}`} opacity={picked == null || active ? 1 : 0.45}>
              {active && <Rect x={padLeft + slot * i + 2} y={padTop} width={slot - 4} height={plotHeight} rx={6} fill={COLORS.surfaceAlt} />}
              {[[Number(r.a) || 0, COMPARE_COLORS.a, -1], [Number(r.b) || 0, COMPARE_COLORS.b, 1]].map(([v, c, side]) => {
                const h = Math.max(v > 0 ? 2 : 0, (v / max) * plotHeight);
                const x = side < 0 ? cx - gap / 2 - bar : cx + gap / 2;
                return <Rect key={side} x={x} y={padTop + plotHeight - h} width={bar} height={h} rx={Math.min(4, bar / 3)} fill={c} />;
              })}
              <SvgText {...svgFont(active ? 600 : 400)} x={cx} y={height - padBottom + 16} fontSize="11" fill={active ? COLORS.text : COLORS.muted} textAnchor="middle">
                {String(r.label).length > chars ? `${String(r.label).slice(0, chars - 1)}…` : String(r.label)}
              </SvgText>
            </G>
          );
        })}
        {picked != null && rows[picked] && (() => {
          const r = rows[picked];
          const a = Number(r.a) || 0; const b = Number(r.b) || 0;
          const change = b ? ((a - b) / Math.abs(b)) * 100 : (a ? 100 : 0);
          const lines = [String(r.label), `${labels[0]}: ${fmt(a)}`, `${labels[1]}: ${fmt(b)}`, `Change: ${change >= 0 ? '+' : ''}${change.toFixed(1)}%`];
          const w = Math.min(width - 8, Math.max(...lines.map((l) => l.length)) * 6.4 + 18);
          const cx = padLeft + slot * picked + slot / 2;
          const left = Math.max(4, Math.min(width - w - 4, cx + slot / 2 + 4 > width - w ? cx - w - slot / 2 : cx + slot / 2 - 2));
          return (
            <G>
              <Rect x={left} y={padTop} width={w} height={10 + lines.length * 16} rx={8} fill={COLORS.text} opacity={0.94} />
              {lines.map((l, k) => (
                <SvgText key={k} {...svgFont(k === 0 ? 700 : 500)} x={left + 9} y={padTop + 17 + k * 16} fontSize="12"
                  fill={k === 1 ? '#8CC4FF' : k === 2 ? '#FFB199' : COLORS.surface}>{l}</SvgText>
              ))}
            </G>
          );
        })()}
      </Svg>
      {rows.map((r, i) => (
        <Pressable
          key={`hit-${i}`}
          accessibilityRole="button"
          accessibilityLabel={`${r.label}: ${labels[0]} ${fmt(Number(r.a) || 0)}, ${labels[1]} ${fmt(Number(r.b) || 0)}`}
          onHoverIn={() => setPicked(i)}
          onHoverOut={() => setPicked((p) => (p === i ? null : p))}
          onPress={() => setPicked(picked === i ? null : i)}
          style={{ position: 'absolute', left: padLeft + slot * i, top: padTop, width: slot, height: plotHeight + padBottom }}
        />
      ))}
      <CompareLegend labels={labels} />
    </View>
  );
}

/** Change from B to A per category (A − B), gains green and drops red, largest first. */
export function ChangeChart({ rows = [], format = compact, percent = false, limit = 12 }) {
  const items = rows.map((r) => {
    const a = Number(r.a) || 0; const b = Number(r.b) || 0;
    const value = percent ? (b ? ((a - b) / Math.abs(b)) * 100 : (a ? 100 : 0)) : a - b;
    return { label: r.label, value, fmt: r.format };
  }).filter((r) => Math.abs(r.value) > 0.0001).sort((p, q) => Math.abs(q.value) - Math.abs(p.value)).slice(0, limit);
  if (!items.length) return <EmptyChart label="No change between the two periods." />;
  const max = Math.max(...items.map((r) => Math.abs(r.value)));
  const show = (r) => (percent ? `${r.value >= 0 ? '+' : '−'}${Math.abs(r.value).toFixed(1)}%` : `${r.value >= 0 ? '+' : '−'}${(r.fmt || format)(Math.abs(r.value))}`);
  return (
    <View>
      {items.map((r, i) => {
        const up = r.value >= 0;
        const ratio = Math.abs(r.value) / (max || 1);
        return (
          <View key={`${r.label}-${i}`} style={[styles.row, { alignItems: 'center', gap: 10, paddingVertical: 5 }]}>
            <RNText style={{ width: '30%', fontSize: 12.5, color: COLORS.text, fontWeight: '600' }} numberOfLines={1}>{r.label}</RNText>
            <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center' }}>
              <View style={{ flex: 1, alignItems: 'flex-end' }}>
                {!up && <GrowBarFixed ratio={ratio} color={COLORS.danger} align="right" />}
              </View>
              <View style={{ width: 1.5, height: 20, backgroundColor: COLORS.muted, opacity: 0.6 }} />
              <View style={{ flex: 1 }}>
                {up && <GrowBarFixed ratio={ratio} color={COLORS.success} />}
              </View>
            </View>
            <RNText style={{ width: 96, textAlign: 'right', fontSize: 12.5, fontWeight: '700', color: up ? COLORS.success : COLORS.danger, fontVariant: ['tabular-nums'] }} numberOfLines={1}>
              {up ? '▲' : '▼'} {show(r)}
            </RNText>
          </View>
        );
      })}
      <View style={[styles.row, { justifyContent: 'center', gap: 18, marginTop: 6 }]}>
        <RNText style={{ fontSize: 11.5, color: COLORS.danger }}>◀ lower in A</RNText>
        <RNText style={{ fontSize: 11.5, color: COLORS.success }}>higher in A ▶</RNText>
      </View>
    </View>
  );
}

function GrowBarFixed({ ratio, color, align = 'left' }) {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(value, { toValue: Math.max(0.02, Math.min(1, ratio)), duration: 650, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start();
  }, [value, ratio]);
  return (
    <Animated.View style={{
      height: 14, backgroundColor: color, opacity: 0.9,
      borderTopRightRadius: align === 'left' ? 4 : 0, borderBottomRightRadius: align === 'left' ? 4 : 0,
      borderTopLeftRadius: align === 'right' ? 4 : 0, borderBottomLeftRadius: align === 'right' ? 4 : 0,
      width: value.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }),
    }}
    />
  );
}

/** The mix in A beside the mix in B (two donuts, one colour per category). */
export function ShareCompare({ rows = [], labels = ['A', 'B'], format = compact, limit = 7 }) {
  const top = [...rows].sort((p, q) => (Number(q.a) || 0) + (Number(q.b) || 0) - (Number(p.a) || 0) - (Number(p.b) || 0));
  const head = top.slice(0, limit);
  const rest = top.slice(limit);
  if (rest.length) head.push({ label: 'Others', a: rest.reduce((s, r) => s + (Number(r.a) || 0), 0), b: rest.reduce((s, r) => s + (Number(r.b) || 0), 0) });
  const colour = Object.fromEntries(head.map((r, i) => [r.label, CHART_COLORS[i % CHART_COLORS.length]]));
  const ring = (side) => {
    const total = head.reduce((s, r) => s + (Number(r[side]) || 0), 0);
    const size = 150; const radius = size / 2 - 4; const inner = radius * 0.6;
    let angle = 0;
    return (
      <View style={{ alignItems: 'center', flex: 1, minWidth: 160 }}>
        <RNText style={{ fontSize: 12.5, fontWeight: '700', color: side === 'a' ? COMPARE_COLORS.a : COMPARE_COLORS.b, marginBottom: 6 }} numberOfLines={1}>{labels[side === 'a' ? 0 : 1]}</RNText>
        {total > 0 ? (
          <Svg width={size} height={size}>
            {head.filter((r) => Number(r[side]) > 0).map((r) => {
              const sweep = (Number(r[side]) / total) * 360;
              const d = arcPath(size / 2, size / 2, radius, inner, angle, angle + Math.min(359.6, sweep) - (sweep < 359.6 ? 0.6 : 0));
              angle += sweep;
              return <Path key={r.label} d={d} fill={colour[r.label]} />;
            })}
            <SvgText {...svgFont(700)} x={size / 2} y={size / 2 + 5} fontSize="13" fill={COLORS.text} textAnchor="middle">{format(total)}</SvgText>
          </Svg>
        ) : <EmptyChart />}
      </View>
    );
  };
  if (!head.length) return <EmptyChart />;
  const totA = head.reduce((s, r) => s + (Number(r.a) || 0), 0) || 1;
  const totB = head.reduce((s, r) => s + (Number(r.b) || 0), 0) || 1;
  return (
    <View>
      <View style={[styles.row, { gap: 12, flexWrap: 'wrap', justifyContent: 'space-around' }]}>
        {ring('a')}
        {ring('b')}
      </View>
      <View style={{ marginTop: 10 }}>
        <View style={[styles.row, { paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: COLORS.border }]}>
          <RNText style={{ flex: 1, fontSize: 11.5, color: COLORS.muted, fontWeight: '700' }}>SHARE</RNText>
          <RNText style={{ width: 64, textAlign: 'right', fontSize: 11.5, color: COMPARE_COLORS.a, fontWeight: '700' }}>A</RNText>
          <RNText style={{ width: 64, textAlign: 'right', fontSize: 11.5, color: COMPARE_COLORS.b, fontWeight: '700' }}>B</RNText>
          <RNText style={{ width: 70, textAlign: 'right', fontSize: 11.5, color: COLORS.muted, fontWeight: '700' }}>POINTS</RNText>
        </View>
        {head.map((r) => {
          const sa = ((Number(r.a) || 0) / totA) * 100; const sb = ((Number(r.b) || 0) / totB) * 100;
          const d = sa - sb;
          return (
            <View key={r.label} style={[styles.row, { alignItems: 'center', paddingVertical: 4 }]}>
              <View style={[styles.row, { flex: 1, gap: 6, alignItems: 'center' }]}>
                <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: colour[r.label] }} />
                <RNText style={{ fontSize: 12.5, color: COLORS.text, flex: 1 }} numberOfLines={1}>{r.label}</RNText>
              </View>
              <RNText style={{ width: 64, textAlign: 'right', fontSize: 12.5, color: COLORS.text, fontVariant: ['tabular-nums'] }}>{sa.toFixed(1)}%</RNText>
              <RNText style={{ width: 64, textAlign: 'right', fontSize: 12.5, color: COLORS.text, fontVariant: ['tabular-nums'] }}>{sb.toFixed(1)}%</RNText>
              <RNText style={{ width: 70, textAlign: 'right', fontSize: 12.5, fontWeight: '700', color: Math.abs(d) < 0.05 ? COLORS.muted : d > 0 ? COLORS.success : COLORS.danger, fontVariant: ['tabular-nums'] }}>
                {d > 0 ? '+' : d < 0 ? '−' : ''}{Math.abs(d).toFixed(1)}
              </RNText>
            </View>
          );
        })}
      </View>
    </View>
  );
}

/** A and B over time with a soft area under A, dots and a hover read-out. */
function TrendCompareBase({ a = [], b = [], height = 260, width = 340, format = compact, fullFormat, labels = ['A', 'B'], xLabels = null }) {
  const [picked, setPicked] = useState(null);
  const n = Math.max(a.length, b.length);
  if (n < 2) return <EmptyChart label="At least two points are needed for a trend line." />;
  const padLeft = 48; const padBottom = 30; const padTop = 16;
  const plotWidth = width - padLeft - 12; const plotHeight = height - padBottom - padTop;
  const va = a.map((d) => Number(d) || 0); const vb = b.map((d) => Number(d) || 0);
  const max = niceMax(Math.max(1, ...va, ...vb));
  const stepX = plotWidth / (n - 1);
  const xy = (v, i) => [padLeft + stepX * i, padTop + plotHeight - (v / max) * plotHeight];
  const line = (vals) => vals.map((v, i) => xy(v, i).join(',')).join(' ');
  const area = va.length > 1
    ? `M ${padLeft} ${padTop + plotHeight} ${va.map((v, i) => `L ${xy(v, i).join(' ')}`).join(' ')} L ${xy(0, va.length - 1)[0]} ${padTop + plotHeight} Z`
    : null;
  const fmt = fullFormat || format;
  const every = Math.max(1, Math.ceil(n / Math.max(4, Math.floor(plotWidth / 56))));
  const dots = n <= 45;
  return (
    <View style={{ width: '100%' }}>
      <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
          const y = padTop + plotHeight * (1 - tick);
          return (
            <G key={tick}>
              <Line x1={padLeft} y1={y} x2={width - 12} y2={y} stroke={COLORS.border} strokeWidth={1} strokeDasharray={tick ? '3 4' : undefined} />
              <SvgText {...svgFont()} x={padLeft - 6} y={y + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">{format(max * tick)}</SvgText>
            </G>
          );
        })}
        {area && <Path d={area} fill={COMPARE_COLORS.a} opacity={0.1} />}
        {vb.length > 1 && <Polyline points={line(vb)} fill="none" stroke={COMPARE_COLORS.b} strokeWidth={2.2} strokeDasharray="6 4" strokeLinejoin="round" />}
        {va.length > 1 && <Polyline points={line(va)} fill="none" stroke={COMPARE_COLORS.a} strokeWidth={2.8} strokeLinejoin="round" />}
        {dots && vb.map((v, i) => { const [x, y] = xy(v, i); return <Circle key={`b${i}`} cx={x} cy={y} r={2.6} fill={COLORS.surface} stroke={COMPARE_COLORS.b} strokeWidth={1.6} />; })}
        {dots && va.map((v, i) => { const [x, y] = xy(v, i); return <Circle key={`a${i}`} cx={x} cy={y} r={3} fill={COMPARE_COLORS.a} />; })}
        {Array.from({ length: n }).map((_, i) => (i % every !== 0 && i !== n - 1 ? null : (
          <SvgText {...svgFont()} key={i} x={padLeft + stepX * i} y={height - padBottom + 17} fontSize="11" fill={COLORS.muted} textAnchor="middle">
            {xLabels ? xLabels[i] : i + 1}
          </SvgText>
        )))}
        {picked != null && (() => {
          const x = padLeft + stepX * picked;
          const lines = [xLabels ? `${xLabels[picked]}` : `Day ${picked + 1}`];
          if (picked < va.length) lines.push(`${labels[0]}: ${fmt(va[picked])}`);
          if (picked < vb.length) lines.push(`${labels[1]}: ${fmt(vb[picked])}`);
          const w = Math.min(width - 8, Math.max(...lines.map((l) => l.length)) * 6.4 + 18);
          const left = x + 10 + w > width ? x - w - 10 : x + 10;
          return (
            <G>
              <Line x1={x} y1={padTop} x2={x} y2={padTop + plotHeight} stroke={COLORS.muted} strokeWidth={1} strokeDasharray="3 3" />
              {picked < va.length && <Circle cx={x} cy={xy(va[picked], picked)[1]} r={5} fill={COMPARE_COLORS.a} stroke={COLORS.surface} strokeWidth={2} />}
              {picked < vb.length && <Circle cx={x} cy={xy(vb[picked], picked)[1]} r={5} fill={COMPARE_COLORS.b} stroke={COLORS.surface} strokeWidth={2} />}
              <Rect x={left} y={padTop} width={w} height={10 + lines.length * 16} rx={8} fill={COLORS.text} opacity={0.94} />
              {lines.map((l, k) => (
                <SvgText key={k} {...svgFont(k === 0 ? 700 : 500)} x={left + 9} y={padTop + 17 + k * 16} fontSize="12"
                  fill={k === 1 ? '#8CC4FF' : k === 2 ? '#FFB199' : COLORS.surface}>{l}</SvgText>
              ))}
            </G>
          );
        })()}
      </Svg>
      {Array.from({ length: n }).map((_, i) => (
        <Pressable
          key={`hit-${i}`}
          accessibilityRole="button"
          accessibilityLabel={`${xLabels ? xLabels[i] : `Day ${i + 1}`}: ${labels[0]} ${fmt(va[i] || 0)}, ${labels[1]} ${fmt(vb[i] || 0)}`}
          onHoverIn={() => setPicked(i)}
          onHoverOut={() => setPicked((p) => (p === i ? null : p))}
          onPress={() => setPicked(picked === i ? null : i)}
          style={{ position: 'absolute', left: padLeft + stepX * i - stepX / 2, top: padTop, width: Math.max(stepX, 4), height: plotHeight }}
        />
      ))}
      <CompareLegend labels={labels} dashedB />
    </View>
  );
}

export const GroupedColumnChart = growIn(autoWidth(GroupedColumnChartBase));
export const TrendCompare = growIn(autoWidth(TrendCompareBase));

/** A small segmented switch for chart views: options = [[key, label]]. */
export function ChartSwitch({ options = [], value, onChange }) {
  return (
    <View style={{ flexDirection: 'row', backgroundColor: COLORS.surfaceAlt, borderRadius: 10, padding: 3, alignSelf: 'flex-start', flexWrap: 'wrap' }}>
      {options.map(([k, l]) => {
        const on = value === k;
        return (
          <Pressable
            key={k}
            onPress={() => onChange(k)}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            style={({ hovered }) => ({
              paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8,
              backgroundColor: on ? COLORS.surface : hovered ? 'rgba(127,127,127,0.08)' : 'transparent',
              ...(on ? { shadowColor: '#0B2545', shadowOpacity: 0.12, shadowRadius: 4, shadowOffset: { width: 0, height: 1 }, elevation: 1 } : {}),
            })}
          >
            <RNText style={{ fontSize: 12.5, fontWeight: on ? '700' : '500', color: on ? COLORS.primary : COLORS.muted }}>{l}</RNText>
          </Pressable>
        );
      })}
    </View>
  );
}


/* ------------------------------------------------------------------ */
/* 7.22: several series over the same months                            */
/* ------------------------------------------------------------------ */

/** Legend chips for multi-series charts: [{ label, color }]. */
export function SeriesLegend({ series = [] }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 6 }}>
      {series.map((s) => (
        <View key={s.label} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View style={{ width: 14, height: 4, borderRadius: 2, backgroundColor: s.color }} />
          <RNText style={{ fontSize: 12, color: COLORS.muted }}>{s.label}</RNText>
        </View>
      ))}
    </View>
  );
}

function hitColumns(n, padLeft, slot, padTop, plotHeight, onPick, labels) {
  return Array.from({ length: n }, (_, i) => (
    <Pressable
      key={`hit-${i}`}
      accessibilityRole="button"
      accessibilityLabel={String(labels[i])}
      onHoverIn={() => onPick(i)}
      onHoverOut={() => onPick((p) => (p === i ? null : p))}
      onPress={() => onPick(i)}
      style={{ position: 'absolute', left: padLeft + slot * i, top: padTop, width: slot, height: plotHeight + 30 }}
    />
  ));
}

/** One line per series. `labels` along the bottom, series = [{ label, color, values }]. */
function MultiLineChartBase({ labels = [], series = [], height = 240, width = 340, format = compact, fullFormat }) {
  const [picked, setPicked] = useState(null);
  const n = labels.length;
  if (n < 2 || !series.length || series.every((s) => s.values.every((v) => !Number(v)))) {
    return <EmptyChart label="At least two months with sales are needed for a trend." />;
  }
  const padLeft = 46; const padBottom = 30; const padTop = 12;
  const plotWidth = width - padLeft - 10; const plotHeight = height - padBottom - padTop;
  const max = niceMax(Math.max(1, ...series.flatMap((s) => s.values.map((v) => Number(v) || 0))));
  const stepX = plotWidth / (n - 1);
  const pt = (v, i) => [padLeft + stepX * i, padTop + plotHeight - ((Number(v) || 0) / max) * plotHeight];
  const fmt = fullFormat || format;
  return (
    <View style={{ width: '100%' }}>
      <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        {[0, 0.5, 1].map((tick) => {
          const y = padTop + plotHeight * (1 - tick);
          return (
            <G key={tick}>
              <Line x1={padLeft} y1={y} x2={width - 10} y2={y} stroke={COLORS.border} strokeWidth={1} />
              <SvgText {...svgFont()} x={padLeft - 6} y={y + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">{format(max * tick)}</SvgText>
            </G>
          );
        })}
        {series.map((s) => (
          <G key={s.label}>
            <Polyline points={s.values.map((v, i) => pt(v, i).join(',')).join(' ')} fill="none" stroke={s.color} strokeWidth={2.4} />
            {s.values.map((v, i) => { const [x, y] = pt(v, i); return <Circle key={i} cx={x} cy={y} r={3} fill={s.color} />; })}
          </G>
        ))}
        {labels.map((l, i) => {
          if (n > 8 && i % Math.ceil(n / 6) !== 0 && i !== n - 1) return null;
          return <SvgText key={i} {...svgFont()} x={padLeft + stepX * i} y={height - 10} fontSize="11" fill={COLORS.muted} textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}>{l}</SvgText>;
        })}
        {picked != null && (() => {
          const x = padLeft + stepX * picked;
          const lines = [String(labels[picked]), ...series.map((s) => `${s.label}: ${fmt(Number(s.values[picked]) || 0)}`)];
          const w = Math.min(width - 8, Math.max(...lines.map((l) => l.length)) * 6.6 + 16);
          const left = Math.max(4, Math.min(width - w - 4, x - w / 2));
          return (
            <G>
              <Line x1={x} y1={padTop} x2={x} y2={padTop + plotHeight} stroke={COLORS.muted} strokeWidth={1} strokeDasharray="3 3" />
              <Rect x={left} y={padTop} width={w} height={8 + lines.length * 16} rx={6} fill={COLORS.text} opacity={0.92} />
              {lines.map((l, i) => <SvgText key={i} {...svgFont(600)} x={left + 8} y={padTop + 16 + i * 16} fontSize="12" fill={COLORS.surface}>{l}</SvgText>)}
            </G>
          );
        })()}
      </Svg>
      {hitColumns(n, padLeft - stepX / 2, stepX, padTop, plotHeight, setPicked, labels)}
      <SeriesLegend series={series} />
    </View>
  );
}

/** Grouped bars per label, one bar per series; values may be negative
    (a zero line is drawn). series = [{ label, color, values }]. */
function MultiBarChartBase({ labels = [], series = [], height = 240, width = 340, format = compact, fullFormat }) {
  const [picked, setPicked] = useState(null);
  const n = labels.length;
  const all = series.flatMap((s) => s.values.filter((v) => v != null).map(Number));
  if (!n || !series.length || !all.length) return <EmptyChart label="No targets to compare with for this period." />;
  const padLeft = 46; const padBottom = 30; const padTop = 12;
  const plotWidth = width - padLeft - 8; const plotHeight = height - padBottom - padTop;
  const hi = Math.max(0, ...all);
  const lo = Math.min(0, ...all);
  const top = hi > 0 ? niceMax(hi) : (lo < 0 ? 0 : 10);
  const bottom = lo < 0 ? -niceMax(-lo) : 0;
  const span = top - bottom;
  const y = (v) => padTop + ((top - v) / span) * plotHeight;
  const slot = plotWidth / n;
  const bar = Math.max(3, Math.min(22, (slot * 0.8) / series.length));
  const fmt = fullFormat || format;
  return (
    <View style={{ width: '100%' }}>
      <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        {[...new Set([top, 0, bottom])].map((t, k) => (
          <G key={k}>
            <Line x1={padLeft} y1={y(t)} x2={width - 8} y2={y(t)} stroke={COLORS.border} strokeWidth={1} />
            <SvgText {...svgFont()} x={padLeft - 6} y={y(t) + 4} fontSize="11" fill={COLORS.muted} textAnchor="end">{format(t)}</SvgText>
          </G>
        ))}
        <Line x1={padLeft} y1={y(0)} x2={width - 8} y2={y(0)} stroke={COLORS.muted} strokeWidth={1.2} />
        {labels.map((l, i) => {
          const x0 = padLeft + slot * i + (slot - bar * series.length) / 2;
          return (
            <G key={i}>
              {series.map((s, j) => {
                const v = s.values[i];
                if (v == null) return null;
                const h = Math.abs(y(Number(v)) - y(0));
                return <Rect key={s.label} x={x0 + j * bar} y={Number(v) >= 0 ? y(Number(v)) : y(0)} width={bar - 1} height={Math.max(1, h)} fill={s.color} rx={2} />;
              })}
              {(n <= 8 || i % Math.ceil(n / 6) === 0 || i === n - 1) && (
                <SvgText {...svgFont()} x={padLeft + slot * i + slot / 2} y={height - 10} fontSize="11" fill={COLORS.muted} textAnchor="middle">{l}</SvgText>
              )}
            </G>
          );
        })}
        {picked != null && (() => {
          const x = padLeft + slot * picked + slot / 2;
          const lines = [String(labels[picked]), ...series.map((s) => `${s.label}: ${s.values[picked] == null ? '—' : fmt(Number(s.values[picked]))}`)];
          const w = Math.min(width - 8, Math.max(...lines.map((l) => l.length)) * 6.6 + 16);
          const left = Math.max(4, Math.min(width - w - 4, x - w / 2));
          return (
            <G>
              <Rect x={left} y={padTop} width={w} height={8 + lines.length * 16} rx={6} fill={COLORS.text} opacity={0.92} />
              {lines.map((l, k) => <SvgText key={k} {...svgFont(600)} x={left + 8} y={padTop + 16 + k * 16} fontSize="12" fill={COLORS.surface}>{l}</SvgText>)}
            </G>
          );
        })()}
      </Svg>
      {hitColumns(n, padLeft, slot, padTop, plotHeight, setPicked, labels)}
      <SeriesLegend series={series} />
    </View>
  );
}

export const MultiLineChart = autoWidth(MultiLineChartBase);
export const MultiBarChart = autoWidth(MultiBarChartBase);
