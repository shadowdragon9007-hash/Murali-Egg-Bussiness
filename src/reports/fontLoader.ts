import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';

let cachedTamilFontBase64: string | null = null;

/**
 * Loads Noto Sans Tamil TTF from bundled package assets as base64
 * so `expo-print` HTML-to-PDF renders crisp Tamil glyphs offline on iOS & Android.
 */
export async function getNotoSansTamilBase64(): Promise<string | null> {
  if (cachedTamilFontBase64) {
    return cachedTamilFontBase64;
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fontModule = require('@expo-google-fonts/noto-sans-tamil/400Regular/NotoSansTamil_400Regular.ttf');
    const [asset] = await Asset.loadAsync(fontModule);
    const uri = asset?.localUri ?? asset?.uri;
    if (!uri) {
      return null;
    }
    const base64 = await new File(uri).base64();
    cachedTamilFontBase64 = base64;
    return base64;
  } catch {
    return null;
  }
}
