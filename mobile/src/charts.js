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
