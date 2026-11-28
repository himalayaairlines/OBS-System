/**
 * Text and TextInput with Work Sans on iOS / Android.
 *
 * On the web a global CSS rule (src/fonts.js) already sets Work Sans
 * everywhere. Native apps have no such rule, so every screen imports Text and
 * TextInput from here instead of 'react-native'. The style's fontWeight picks
 * the matching registered family (WorkSans-400 ... WorkSans-800). A style that
 * sets its own fontFamily is left alone, and if the font could not be loaded
 * (offline first start) text simply uses the system font.
 */
import React from 'react';
import { Platform, StyleSheet, Text as RNText, TextInput as RNTextInput } from 'react-native';

import { nativeFamily } from './fonts';
import { getPrefs } from './prefs';
import { translate } from './i18n/app';

/* 7.18: the chosen language and text size apply to every Text in the app. */
function translated(children, lang) {
  if (lang === 'en' || children == null) return children;
  if (typeof children === 'string') return translate(children, lang);
  if (Array.isArray(children)) return children.map((c) => (typeof c === 'string' ? translate(c, lang) : c));
  return children;
}

function scaled(style, factor) {
  if (factor === 1) return style;
  const flat = StyleSheet.flatten(style) || {};
  if (!flat.fontSize) return style;
  return [style, { fontSize: Math.round(flat.fontSize * factor * 10) / 10,
    ...(flat.lineHeight ? { lineHeight: Math.round(flat.lineHeight * factor) } : {}) }];
}

function withWorkSans(style) {
  const flat = StyleSheet.flatten(style) || {};
  if (flat.fontFamily) return style;
  const family = nativeFamily(flat.fontWeight);
  if (!family) return style;
  // The weight lives in the family itself; a leftover fontWeight would make
  // Android synthesise a fake bold on top of it.
  return [style, { fontFamily: family, fontWeight: 'normal' }];
}

const AppText = React.forwardRef(function AppText(props, ref) {
  const { language, textScale } = getPrefs();
  const style = scaled(props.style, textScale);
  return (
    <RNText {...props} ref={ref} style={Platform.OS === 'web' ? style : withWorkSans(style)}>
      {translated(props.children, language)}
    </RNText>
  );
});

const AppTextInput = React.forwardRef(function AppTextInput(props, ref) {
  const { language, textScale } = getPrefs();
  const style = scaled(props.style, textScale);
  return (
    <RNTextInput
      {...props}
      ref={ref}
      placeholder={typeof props.placeholder === 'string' ? translate(props.placeholder, language) : props.placeholder}
      style={Platform.OS === 'web' ? style : withWorkSans(style)}
    />
  );
});

export const Text = AppText;
export const TextInput = AppTextInput;
