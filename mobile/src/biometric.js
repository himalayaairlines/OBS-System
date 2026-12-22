/*
 * 7.26: fingerprint / Face ID sign-in for cabin crew, on the phone and tablet apps.
 *
 * Turning it on asks for the password once more; the server then gives this
 * device a random key. The key is kept in the phone's secure storage (Keychain
 * on iPhone, Keystore on Android) and is only sent after the fingerprint or
 * face check succeeds. The password itself is never stored. The server stops
 * accepting the key when the password changes, the account is locked or
 * disabled, or biometric sign-in is turned off.
 */
import { Platform } from 'react-native';
import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';

import { ApiError, api } from './api';

const DEVICE_KEY = 'obs.deviceId';
const BIO_KEY = 'obs.biometric';
const CREW_ROLES = ['crew', 'crew_supervisor'];
const STORE = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const BIOMETRIC_PLATFORM = Platform.OS === 'ios' || Platform.OS === 'android';

export function biometricRole(role) {
  return CREW_ROLES.includes(role);
}

function randomId() {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += hex[Math.floor(Math.random() * 16)];
  return `${Platform.OS}-${out}`;
}

export async function deviceId() {
  let id = await SecureStore.getItemAsync(DEVICE_KEY, STORE).catch(() => null);
  if (!id) {
    id = randomId();
    await SecureStore.setItemAsync(DEVICE_KEY, id, STORE);
  }
  return id;
}

/** What this phone can do: { available, enrolled, label } (label: "Face ID", "fingerprint"...). */
export async function biometricSupport() {
  if (!BIOMETRIC_PLATFORM) return { available: false, enrolled: false, label: 'Biometric' };
  try {
    const [hardware, enrolled, types] = await Promise.all([
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
      LocalAuthentication.supportedAuthenticationTypesAsync(),
    ]);
    const face = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION);
    const finger = types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT);
    const label = Platform.OS === 'ios' ? (face ? 'Face ID' : 'Touch ID') : (finger ? 'fingerprint' : face ? 'face unlock' : 'biometric');
    return { available: !!hardware, enrolled: !!enrolled, label };
  } catch {
    return { available: false, enrolled: false, label: 'Biometric' };
  }
}

/** The account set up for biometric sign-in on this device: { employee_id, name } or null. */
export async function biometricAccount() {
  if (!BIOMETRIC_PLATFORM) return null;
  try {
    const saved = JSON.parse((await SecureStore.getItemAsync(BIO_KEY, STORE)) || 'null');
    return saved?.employee_id && saved?.key ? { employee_id: saved.employee_id, name: saved.name } : null;
  } catch {
    return null;
  }
}

async function check(prompt) {
  const result = await LocalAuthentication.authenticateAsync({
    promptMessage: prompt,
    cancelLabel: 'Cancel',
    disableDeviceFallback: true,   // the fingerprint or face only, not the phone's PIN
  });
  if (!result.success) {
    const cancelled = ['user_cancel', 'system_cancel', 'app_cancel'].includes(result.error);
    throw new ApiError(cancelled ? '' : 'The fingerprint / face was not recognised. Try again or sign in with your password.', 0);
  }
}

/** Turn it on for the signed-in crew member (needs their password again). */
export async function enableBiometric(user, password) {
  const support = await biometricSupport();
  if (!support.available || !support.enrolled) {
    throw new ApiError(`Set up ${support.label === 'biometric' ? 'a fingerprint or face' : support.label} in the phone's settings first.`, 0);
  }
  await check('Confirm to turn on biometric sign-in');
  const id = await deviceId();
  const out = await api('/login/biometric/enable', {
    method: 'POST',
    body: { password, device_id: id, device_name: `${Platform.OS === 'ios' ? 'iPhone / iPad' : 'Android'} app` },
  });
  await SecureStore.setItemAsync(BIO_KEY, JSON.stringify({ employee_id: out.employee_id, name: user.name, key: out.key }), STORE);
  return true;
}

/** Turn it off on this device (and on the server, when it can be reached). */
export async function disableBiometric({ server = true } = {}) {
  if (server) {
    try {
      await api('/login/biometric/disable', { method: 'POST', body: { device_id: await deviceId() } });
    } catch { /* offline: the key is forgotten here anyway */ }
  }
  await SecureStore.deleteItemAsync(BIO_KEY, STORE).catch(() => {});
}

/** Fingerprint / face check, then sign in. Returns the session (like /login). */
export async function biometricLogin() {
  const raw = await SecureStore.getItemAsync(BIO_KEY, STORE).catch(() => null);
  const saved = raw ? JSON.parse(raw) : null;
  if (!saved?.key) throw new ApiError('Biometric sign-in is not set up on this device.', 0);
  await check('Sign in to Himalaya OBS');
  try {
    return await api('/login/biometric', {
      method: 'POST', auth: false,
      body: { employee_id: saved.employee_id, device_id: await deviceId(), key: saved.key },
    });
  } catch (error) {
    // The server no longer accepts this key (password changed, locked...): forget it.
    if (error.status === 401) await SecureStore.deleteItemAsync(BIO_KEY, STORE).catch(() => {});
    throw error;
  }
}

/** Is it on for this user on this device (asks the server when online)? */
export async function biometricEnabledFor(user) {
  const account = await biometricAccount();
  if (!account || account.employee_id !== user?.employee_id) return false;
  try {
    const out = await api('/login/biometric/status', { method: 'POST', body: { device_id: await deviceId() } });
    if (!out.enabled) await SecureStore.deleteItemAsync(BIO_KEY, STORE).catch(() => {});
    return !!out.enabled;
  } catch {
    return true;  // offline: trust what this device has
  }
}
