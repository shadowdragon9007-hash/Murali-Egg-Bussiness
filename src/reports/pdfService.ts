import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';

export async function generateAndSharePdf(html: string): Promise<string> {
  const { uri } = await Print.printToFileAsync({ html });
  const canShare = await Sharing.isAvailableAsync();
  if (canShare) {
    await Sharing.shareAsync(uri, {
      mimeType: 'application/pdf',
      UTI: 'com.adobe.pdf',
    });
  }
  return uri;
}
