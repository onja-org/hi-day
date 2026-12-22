import { safeStorage } from 'electron';
import type { QueueSealer } from './pending-timer-ops';

/**
 * The offline timer queue's encryption: Electron's `safeStorage`, the same
 * OS keychain the session is kept with (`auth-store.ts`). Behind
 * `QueueSealer` so `PendingTimerOps` and its tests need no Electron.
 */
export const safeStorageSealer: QueueSealer = {
  available: () => safeStorage.isEncryptionAvailable(),
  seal: (text) => safeStorage.encryptString(text),
  open: (data) => safeStorage.decryptString(data),
};
