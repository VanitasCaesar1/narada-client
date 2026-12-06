// Node 26 ships an experimental localStorage that warns until it is given a file. Tests use a
// plain in-memory one instead, so they are quiet and each test file starts empty.
const data = new Map<string, string>();

const memoryStorage: Storage = {
  get length() {
    return data.size;
  },
  clear: () => data.clear(),
  getItem: (key) => data.get(key) ?? null,
  key: (index) => [...data.keys()][index] ?? null,
  removeItem: (key) => {
    data.delete(key);
  },
  setItem: (key, value) => {
    data.set(key, String(value));
  },
};

Object.defineProperty(globalThis, "localStorage", { value: memoryStorage, configurable: true, writable: true });
