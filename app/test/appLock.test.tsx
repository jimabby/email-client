/// <reference types="jest" />
const mockKeychain = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k: string) => mockKeychain.get(k) ?? null),
  setItemAsync: jest.fn(async (k: string, v: string) => { mockKeychain.set(k, v); }),
  deleteItemAsync: jest.fn(async (k: string) => { mockKeychain.delete(k); }),
}));
const mockAuth = { level: 2, success: true };
jest.mock('expo-local-authentication', () => ({
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
  getEnrolledLevelAsync: jest.fn(async () => mockAuth.level),
  authenticateAsync: jest.fn(async () => ({ success: mockAuth.success })),
}));

import { useAppLock, shouldLockAfter } from '../src/appLock';

const lock = () => useAppLock.getState();

beforeEach(() => {
  mockKeychain.clear();
  mockAuth.level = 2; mockAuth.success = true;
  useAppLock.setState({ enabled: false, graceSeconds: 0, loaded: false, locked: false, backgroundAt: null });
});

test('grace period arithmetic', () => {
  expect(shouldLockAfter(0, 0)).toBe(true);
  expect(shouldLockAfter(59_000, 60)).toBe(false);
  expect(shouldLockAfter(60_000, 60)).toBe(true);
});

test('turning the lock on needs a device that can authenticate, and a successful prompt', async () => {
  mockAuth.level = 0;
  expect(await lock().setEnabled(true, 'x')).toBe(false);
  mockAuth.level = 2; mockAuth.success = false;
  expect(await lock().setEnabled(true, 'x')).toBe(false);
  expect(lock().enabled).toBe(false);
  mockAuth.success = true;
  expect(await lock().setEnabled(true, 'x')).toBe(true);
  expect(lock().enabled).toBe(true);
});

test('a cold start with the lock on begins locked, and unlocking needs the prompt', async () => {
  await lock().setEnabled(true, 'x');
  useAppLock.setState({ loaded: false, locked: false });
  await lock().load();
  expect(lock().locked).toBe(true);
  mockAuth.success = false;
  expect(await lock().unlock('x')).toBe(false);
  expect(lock().locked).toBe(true);
  mockAuth.success = true;
  expect(await lock().unlock('x')).toBe(true);
  expect(lock().locked).toBe(false);
});

test('returning from the background locks after the grace period, not before', async () => {
  await lock().setEnabled(true, 'x');
  await lock().setGrace(60);
  lock().wentAway(1_000);
  lock().cameBack(30_000);
  expect(lock().locked).toBe(false);
  lock().wentAway(100_000);
  lock().cameBack(161_000);
  expect(lock().locked).toBe(true);
});

test('turning the lock off also needs the prompt', async () => {
  await lock().setEnabled(true, 'x');
  mockAuth.success = false;
  expect(await lock().setEnabled(false, 'x')).toBe(false);
  expect(lock().enabled).toBe(true);
});
