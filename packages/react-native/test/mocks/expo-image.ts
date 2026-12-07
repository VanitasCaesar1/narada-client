// A stand-in for `expo-image`'s static cache methods; `calls` records what was cleared.

export const calls: string[] = [];

export class Image {
  static async clearMemoryCache(): Promise<boolean> {
    calls.push("memory");
    return true;
  }
  static async clearDiskCache(): Promise<boolean> {
    calls.push("disk");
    return true;
  }
}
