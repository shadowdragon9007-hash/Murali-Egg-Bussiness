// Shared Jest environment setup
jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: jest.fn(),
}));

jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn(() => jest.fn()),
}));

jest.mock('expo-print', () => ({
  printToFileAsync: jest.fn(async () => ({ uri: 'file:///tmp/mock-report.pdf' })),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-asset', () => ({
  Asset: {
    loadAsync: jest.fn(async () => [{ localUri: null, uri: null }]),
  },
}));

jest.mock('expo-file-system', () => ({
  File: jest.fn(() => ({
    base64: jest.fn(async () => 'MOCK_BASE64'),
  })),
}));
