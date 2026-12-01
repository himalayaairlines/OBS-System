import React, { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Text } from '../text';

import { COLORS } from '../theme';
import Icon from '../icons';
import FlightSalesScreen from './FlightSalesScreen';
import LogsScreen from './LogsScreen';
import DetailedReportScreen from './DetailedReportScreen';

/*
 * 7.19: Sales for Management and the administrator, in sections:
 *   By flight     every sector with its sales (open one for the detail)
 *   Sales report  the standard onboard sales report (moved from Performance Logs)
 *   Edit sales    every sale line, corrected with remarks (moved from Performance Logs)
 *   Detailed report  the monthly P&L pack in the finance workbook's layout (7.20)
 */
const SECTIONS = [
  { key: 'flights', label: 'By flight', icon: 'plane', hint: 'Sectors and their sales' },
  { key: 'report', label: 'Sales report', icon: 'reports', hint: 'Year, month, day, destination' },
  { key: 'edit', label: 'Edit sales', icon: 'ledger', hint: 'Correct a line with remarks' },
  { key: 'detailed', label: 'Detailed report', icon: 'reports', hint: 'Monthly P&L, sales per pax, comparison' },
];

export default function SalesHub(props) {
  const [section, setSection] = useState('flights');
  return (
    <View style={{ flex: 1 }}>
      <View style={{ backgroundColor: COLORS.surface, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 6 }}>
          {SECTIONS.map((s) => {
            const on = section === s.key;
            return (
              <Pressable
                key={s.key}
                onPress={() => setSection(s.key)}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`${s.label}: ${s.hint}`}
                style={({ hovered }) => ({
                  flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 12,
                  borderBottomWidth: 3, borderBottomColor: on ? COLORS.primary : 'transparent',
                  backgroundColor: hovered && !on ? COLORS.surfaceAlt : 'transparent',
                })}
              >
                <Icon name={s.icon} size={17} color={on ? COLORS.primary : COLORS.muted} />
                <View>
                  <Text style={{ fontSize: 14, fontWeight: on ? '700' : '600', color: on ? COLORS.primary : COLORS.text }}>{s.label}</Text>
                  <Text style={{ fontSize: 11, color: COLORS.muted }} numberOfLines={1}>{s.hint}</Text>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
      <View style={{ flex: 1 }}>
        {section === 'flights' && <FlightSalesScreen {...props} />}
        {section === 'report' && <LogsScreen {...props} only="report" />}
        {section === 'edit' && <LogsScreen {...props} only="sales" />}
        {section === 'detailed' && <DetailedReportScreen {...props} />}
      </View>
    </View>
  );
}
